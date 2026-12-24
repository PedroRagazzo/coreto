// Estado do servidor sobre o PostgreSQL (Prisma).
//
// A estrutura (usuários, espaços, cargos, categorias, canais, membros e conversas
// diretas) é carregada do banco ao iniciar e fica em memória: as checagens de
// permissão rodam a cada evento e precisam ser síncronas. Toda escrita vai
// primeiro ao banco e só depois atualiza a memória. Mensagens não ficam em
// memória: são gravadas e lidas direto do banco. Presença e voz são efêmeras.
//
// Aqui ficam a memória e quem pode o quê (membros, permissões, espaços, canais,
// máscara e salas de voz). O resto está em `store/`, um assunto por arquivo, e
// se usa por `store.accounts`, `store.messages`, `store.sounds`...
//
// Com uma instância só do servidor isso basta; com várias, a memória de cada
// uma precisaria ser invalidada (por exemplo via Redis pub/sub).

import { randomUUID } from 'node:crypto';
import type {
  Category,
  Channel,
  ChannelKind,
  DirectConversation,
  Id,
  Member,
  Role,
  Space,
  SpaceSnapshot,
  User,
  VoiceParticipant,
} from '../../shared/src/models.js';
import type { SignalPayload } from '../../shared/src/protocol.js';
import { loginKey } from '../../shared/src/names.js';
import { ALL_PERMISSIONS, DEFAULT_EVERYONE_PERMISSIONS } from '../../shared/src/permissions.js';
import type { Db } from './db/client.js';
import { toCategory, toChannel, toDirect, toMember, toRole, toSpace } from './db/mappers.js';
import { Masks, type MaskView } from './mask.js';
import { computeChannelPermissions, computeSpacePermissions } from './permissions.js';
import { AccountStore } from './store/accounts.js';
import { AttachmentStore } from './store/attachments.js';
import { AvatarStore } from './store/avatars.js';
import { ConversationStore } from './store/conversations.js';
import { MentionStore } from './store/mentions.js';
import { MessageStore } from './store/messages.js';
import { PollStore } from './store/polls.js';
import { ReactionStore } from './store/reactions.js';
import { MusicSnapshotStore } from './store/music.js';
import { SoundStore } from './store/sounds.js';
import { UnreadStore } from './store/unread.js';

/** Sessão de voz de um usuário: no máximo uma por conta, presa ao socket que entrou. */
export interface VoiceSession extends VoiceParticipant {
  spaceId: Id;
  socketId: string;
  /** Miniatura mais recente da tela (JPEG em data URL), só na memória; vai sob demanda, nunca na lista da sala. */
  streamPreview: string | null;
  /** Quando a miniatura chegou (ms), para limitar o ritmo. */
  streamPreviewAt: number;
  /** Entrou com a máscara na conta: fica sozinha na sala, e ninguém a vê nem a ouve. */
  hidden?: boolean;
  /**
   * Preenchido enquanto a conexão da pessoa está fora do ar (queda de rede): a sessão fica guardada por uns segundos para ela
   * voltar sem sair da chamada. Guarda os sinais que os outros mandaram nesse meio-tempo, entregues quando ela volta.
   */
  pendingSignals?: { from: Id; signal: SignalPayload }[];
  /** Encerra a sessão se a pessoa não voltar a tempo. */
  detachTimer?: ReturnType<typeof setTimeout>;
}

export const toParticipant = ({
  userId,
  channelId,
  muted,
  deafened,
  video,
  streaming,
  streamTitle,
  activity,
  watching,
}: VoiceSession): VoiceParticipant => ({
  userId,
  channelId,
  muted,
  deafened,
  video,
  streaming,
  streamTitle,
  activity,
  watching: [...watching],
});

/** Quem vive dentro do servidor (o bot de música) e precisa saber o que acontece nas salas de voz. */
export interface VoiceObserver {
  /** A sinalização é para um participante que vive no servidor; devolve `true` se foi tratada. */
  signal?(from: Id, to: Id, signal: SignalPayload): boolean;
  /** Alguém entrou na sala de voz (a sessão já está registrada). */
  sessionStarted?(session: VoiceSession): void;
  /** Alguém saiu da sala (por conta própria, desconexão ou porque o canal acabou). */
  sessionEnded?(session: VoiceSession): void;
}

const byPosition = (a: { position: number }, b: { position: number }) => a.position - b.position;
const memberKey = (spaceId: Id, userId: Id) => `${spaceId}:${userId}`;

export class Store {
  readonly users = new Map<Id, User>();
  readonly spaces = new Map<Id, Space>();
  readonly channels = new Map<Id, Channel>();
  readonly directs = new Map<Id, DirectConversation>();
  /** userId → sessão de voz ativa */
  readonly voice = new Map<Id, VoiceSession>();
  readonly voiceObservers = new Set<VoiceObserver>();
  /** Contas com máscara em vigor (ver mask.ts). */
  readonly masks = new Masks();

  private readonly categories = new Map<Id, Category>();
  private readonly roles = new Map<Id, Role>();
  private readonly members = new Map<string, Member>();

  /** Nomes de login (normalizados) com poder total em todos os espaços; vêm de SUPER_ADMIN_NAMES. */
  private superAdminKeys = new Set<string>();

  readonly accounts: AccountStore;
  readonly avatars: AvatarStore;
  readonly conversations: ConversationStore;
  readonly messages: MessageStore;
  readonly polls: PollStore;
  readonly reactions: ReactionStore;
  readonly sounds: SoundStore;
  readonly music: MusicSnapshotStore;
  readonly attachments: AttachmentStore;
  readonly mentions: MentionStore;
  readonly unread: UnreadStore;

  private constructor(private readonly db: Db) {
    this.accounts = new AccountStore(db, this.users);
    this.avatars = new AvatarStore(db, this.users);
    this.conversations = new ConversationStore(db, this.directs, (userId) => this.maskViewOf(userId));
    this.messages = new MessageStore(db, this.directs);
    this.polls = new PollStore(db);
    this.reactions = new ReactionStore(db);
    this.sounds = new SoundStore(db);
    this.music = new MusicSnapshotStore(db);
    this.attachments = new AttachmentStore(db);
    this.mentions = new MentionStore(db, this.channels);
    this.unread = new UnreadStore(db, this);
  }

  /** Carrega a estrutura inteira do banco para a memória. */
  static async load(db: Db): Promise<Store> {
    const store = new Store(db);
    const [users, avatars, spaces, roles, categories, channels, members, directs] = await Promise.all([
      db.user.findMany(),
      db.avatar.findMany({ select: { id: true, userId: true } }),
      db.space.findMany(),
      db.role.findMany(),
      db.category.findMany(),
      db.channel.findMany({ include: { overwrites: true } }),
      db.member.findMany({ include: { roles: { select: { roleId: true } } } }),
      db.directConversation.findMany(),
    ]);
    for (const row of users) {
      store.accounts.track(row);
      if (row.maskedSince && row.maskedUntil) store.masks.set(row.id, { since: row.maskedSince, until: row.maskedUntil });
    }
    for (const { id, userId } of avatars) {
      const user = store.users.get(userId);
      if (user) user.avatarId = id;
    }
    for (const row of spaces) store.spaces.set(row.id, toSpace(row));
    for (const row of roles) store.roles.set(row.id, toRole(row));
    for (const row of categories) store.categories.set(row.id, toCategory(row));
    for (const row of channels) store.channels.set(row.id, toChannel(row));
    for (const row of members) store.members.set(memberKey(row.spaceId, row.userId), toMember(row));
    for (const row of directs) store.directs.set(row.id, toDirect(row));
    return store;
  }

  // ── Máscara ────────────────────────────────────────────────────────────────

  /**
   * Liga a máscara da conta até `until`, ou a tira (`null`). Mudar o prazo de uma máscara em vigor mantém o começo dela:
   * o que estava escondido continua escondido.
   */
  async setMask(userId: Id, until: Date | null): Promise<void> {
    const since = until ? (this.masks.get(userId)?.since ?? new Date()) : null;
    await this.db.user.update({ where: { id: userId }, data: { maskedSince: since, maskedUntil: until } });
    if (since && until) this.masks.set(userId, { since, until });
    else this.masks.delete(userId);
  }

  /** Com o que a conta está olhando: `null` sem máscara. */
  maskViewOf(userId: Id): MaskView | null {
    const mask = this.masks.get(userId);
    return mask ? { viewerId: userId, since: mask.since } : null;
  }

  /** A conta como `viewerId` a vê: para quem está com a máscara, todo mundo (menos ela) está indisponível. */
  userAsSeenBy(viewerId: Id, user: User): User {
    return this.masks.get(viewerId) && user.id !== viewerId ? { ...user, status: 'offline' } : user;
  }

  // ── Membros ────────────────────────────────────────────────────────────────

  async addMember(spaceId: Id, userId: Id): Promise<Member> {
    const row = await this.db.member.upsert({
      where: { spaceId_userId: { spaceId, userId } },
      create: { spaceId, userId },
      update: {},
      include: { roles: { select: { roleId: true } } },
    });
    const member = toMember(row);
    this.members.set(memberKey(spaceId, userId), member);
    return member;
  }

  /** Define (ou tira, com `tag` nulo) a etiqueta de um membro. Devolve o membro atualizado, ou `null` se ele não existe. */
  async setMemberTag(spaceId: Id, userId: Id, tag: string | null, tagColor: string | null): Promise<Member | null> {
    const current = this.member(spaceId, userId);
    if (!current) return null;
    const next = tag ? { tag, tagColor } : { tag: null, tagColor: null };
    await this.db.member.update({ where: { spaceId_userId: { spaceId, userId } }, data: next });
    const updated: Member = { ...current, ...next };
    this.members.set(memberKey(spaceId, userId), updated);
    return updated;
  }

  member(spaceId: Id, userId: Id): Member | null {
    return this.members.get(memberKey(spaceId, userId)) ?? null;
  }

  membersOf(spaceId: Id): Member[] {
    return [...this.members.values()].filter((m) => m.spaceId === spaceId);
  }

  spacesForUser(userId: Id): Space[] {
    return [...this.spaces.values()].filter((space) => this.members.has(memberKey(space.id, userId)));
  }

  sharesSpace(a: Id, b: Id): boolean {
    return this.spacesForUser(a).some((space) => this.members.has(memberKey(space.id, b)));
  }

  /** Define quem é administrador geral, pelo nome da conta (maiúsculas e acentos não importam). */
  setSuperAdmins(names: Iterable<string>): void {
    this.superAdminKeys = new Set([...names].map(loginKey));
  }

  /**
   * Administrador geral: tem todas as permissões em qualquer espaço, inclusive excluí-lo, mesmo sem
   * ser o dono. Vale pelo nome da conta, então a conta precisa existir e ter PIN.
   */
  isSuperAdmin(userId: Id): boolean {
    // Pelo nome da conta, nunca pelo apelido: senão ficar com o nome de um administrador (ou trocar o próprio) mudaria quem manda.
    const accountName = this.accounts.nameOf(userId);
    return accountName !== null && this.superAdminKeys.has(loginKey(accountName));
  }

  permissionsFor(userId: Id, channel: Channel): number {
    const space = this.spaces.get(channel.spaceId);
    const member = this.member(channel.spaceId, userId);
    if (!space || !member) return 0;
    if (this.isSuperAdmin(userId)) return ALL_PERMISSIONS;
    return computeChannelPermissions({ space, member, roles: this.rolesOf(space.id), channel });
  }

  /** Permissões no espaço, sem sobrescritas de canal; 0 para quem não é membro. */
  spacePermissionsFor(userId: Id, spaceId: Id): number {
    const space = this.spaces.get(spaceId);
    const member = this.member(spaceId, userId);
    if (!space || !member) return 0;
    if (this.isSuperAdmin(userId)) return ALL_PERMISSIONS;
    return computeSpacePermissions({ space, member, roles: this.rolesOf(spaceId) });
  }

  private rolesOf(spaceId: Id): Role[] {
    return [...this.roles.values()].filter((r) => r.spaceId === spaceId);
  }

  // ── Criação de espaços e canais ────────────────────────────────────────────

  /**
   * Cria um espaço com o cargo @everyone, as categorias padrão, um canal de
   * texto e um de voz. Como todo espaço é público, todos os usuários viram membros.
   */
  async createSpace(name: string, ownerId: Id): Promise<Space> {
    const space: Space = { id: randomUUID(), name, ownerId, iconUrl: null };
    const everyone: Role = {
      id: space.id,
      spaceId: space.id,
      name: '@everyone',
      color: null,
      position: 0,
      permissions: DEFAULT_EVERYONE_PERMISSIONS,
      hoist: false,
    };
    const categories: Category[] = [
      { id: randomUUID(), spaceId: space.id, name: 'Canais de texto', position: 0 },
      { id: randomUUID(), spaceId: space.id, name: 'Canais de voz', position: 1 },
    ];
    const channels: Channel[] = [
      { id: randomUUID(), spaceId: space.id, categoryId: categories[0].id, name: 'geral', kind: 'text', position: 0, topic: null, keepFiles: false, overwrites: [] },
      { id: randomUUID(), spaceId: space.id, categoryId: categories[1].id, name: 'Geral', kind: 'voice', position: 0, topic: null, keepFiles: false, overwrites: [] },
    ];
    const joinedAt = new Date();
    const members: Member[] = [...this.users.keys()].map((userId) => ({
      spaceId: space.id,
      userId,
      nickname: null,
      tag: null,
      tagColor: null,
      roleIds: [],
      joinedAt: joinedAt.toISOString(),
    }));

    await this.db.$transaction([
      this.db.space.create({ data: { id: space.id, name, ownerId } }),
      this.db.role.create({
        data: { id: everyone.id, spaceId: space.id, name: everyone.name, position: 0, permissions: BigInt(everyone.permissions) },
      }),
      this.db.category.createMany({ data: categories }),
      this.db.channel.createMany({
        data: channels.map(({ overwrites: _none, kind, ...rest }) => ({ ...rest, kind: kind === 'text' ? 'TEXT' : 'VOICE' })),
      }),
      this.db.member.createMany({
        data: members.map(({ userId }) => ({ spaceId: space.id, userId, joinedAt })),
        skipDuplicates: true,
      }),
    ]);

    this.spaces.set(space.id, space);
    this.roles.set(everyone.id, everyone);
    for (const category of categories) this.categories.set(category.id, category);
    for (const channel of channels) this.channels.set(channel.id, channel);
    for (const member of members) this.members.set(memberKey(space.id, member.userId), member);
    return space;
  }

  async updateSpace(spaceId: Id, name: string): Promise<Space> {
    const space = toSpace(await this.db.space.update({ where: { id: spaceId }, data: { name } }));
    this.spaces.set(space.id, space);
    return space;
  }

  /**
   * Apaga o espaço. O banco apaga em cascata cargos, categorias, canais (com
   * mensagens e sobrescritas) e membros; aqui a memória acompanha.
   */
  async deleteSpace(spaceId: Id): Promise<void> {
    await this.db.space.delete({ where: { id: spaceId } });
    this.spaces.delete(spaceId);
    for (const [id, role] of this.roles) if (role.spaceId === spaceId) this.roles.delete(id);
    for (const [id, category] of this.categories) if (category.spaceId === spaceId) this.categories.delete(id);
    for (const [id, channel] of this.channels) if (channel.spaceId === spaceId) this.channels.delete(id);
    for (const [key, member] of this.members) if (member.spaceId === spaceId) this.members.delete(key);
  }

  /**
   * Exclui a conta com tudo dela: mensagens, reações, votos, anexos, sessões, participações e conversas diretas. Os espaços
   * que ela era dona passam para `heirId`. Devolve os anexos que sumiram, para o chamador apagar os arquivos do disco.
   */
  async deleteAccount(userId: Id, heirId: Id): Promise<Id[]> {
    const attachments = await this.db.attachment.findMany({
      where: { OR: [{ uploaderId: userId }, { message: { authorId: userId } }] },
      select: { id: true },
    });
    // O dono de espaço e o autor de mensagem não têm exclusão em cascata: saem na mão, na mesma transação.
    await this.db.$transaction([
      this.db.space.updateMany({ where: { ownerId: userId }, data: { ownerId: heirId } }),
      this.db.message.deleteMany({ where: { authorId: userId } }),
      this.db.user.delete({ where: { id: userId } }),
    ]);
    this.users.delete(userId);
    this.accounts.forget(userId);
    this.voice.delete(userId);
    this.masks.delete(userId);
    for (const [id, space] of this.spaces) if (space.ownerId === userId) this.spaces.set(id, { ...space, ownerId: heirId });
    for (const [key, member] of this.members) if (member.userId === userId) this.members.delete(key);
    for (const [id, direct] of this.directs) if (direct.participantIds.includes(userId)) this.directs.delete(id);
    return attachments.map((a) => a.id);
  }

  categoryIn(spaceId: Id, categoryId: Id): Category | null {
    const category = this.categories.get(categoryId);
    return category?.spaceId === spaceId ? category : null;
  }

  /** Posição logo depois do último canal da categoria (ou da lista sem categoria). */
  private nextChannelPosition(spaceId: Id, categoryId: Id | null): number {
    return [...this.channels.values()]
      .filter((c) => c.spaceId === spaceId && c.categoryId === categoryId)
      .reduce((max, c) => Math.max(max, c.position + 1), 0);
  }

  /** Cria um canal no fim da categoria (ou da lista sem categoria), sem sobrescritas. */
  async createChannel(input: { spaceId: Id; categoryId: Id | null; name: string; kind: ChannelKind }): Promise<Channel> {
    const row = await this.db.channel.create({
      data: {
        spaceId: input.spaceId,
        categoryId: input.categoryId,
        name: input.name,
        kind: input.kind === 'text' ? 'TEXT' : 'VOICE',
        position: this.nextChannelPosition(input.spaceId, input.categoryId),
      },
      include: { overwrites: true },
    });
    const channel = toChannel(row);
    this.channels.set(channel.id, channel);
    return channel;
  }

  /** Altera nome, tópico, categoria ou se guarda os arquivos. Ao mudar de categoria, o canal vai para o fim dela. */
  async updateChannel(
    channelId: Id,
    patch: { name?: string; topic?: string | null; categoryId?: Id | null; keepFiles?: boolean },
  ): Promise<Channel> {
    const current = this.channels.get(channelId);
    if (!current) throw new Error(`Canal inexistente: ${channelId}`);
    const moving = patch.categoryId !== undefined && patch.categoryId !== current.categoryId;
    const row = await this.db.channel.update({
      where: { id: channelId },
      data: {
        ...patch,
        ...(moving && { position: this.nextChannelPosition(current.spaceId, patch.categoryId ?? null) }),
      },
      include: { overwrites: true },
    });
    const channel = toChannel(row);
    this.channels.set(channel.id, channel);
    return channel;
  }

  /** Apaga o canal; o banco apaga junto as mensagens e as sobrescritas dele. */
  async deleteChannel(channelId: Id): Promise<void> {
    await this.db.channel.delete({ where: { id: channelId } });
    this.channels.delete(channelId);
  }

  snapshot(spaceId: Id, userId: Id): SpaceSnapshot | null {
    const space = this.spaces.get(spaceId);
    if (!space || !this.member(spaceId, userId)) return null;

    const permissions: Record<Id, number> = {};
    const channels: Channel[] = [];
    for (const channel of this.channels.values()) {
      if (channel.spaceId !== spaceId) continue;
      const effective = this.permissionsFor(userId, channel);
      if (effective === 0) continue;
      permissions[channel.id] = effective;
      channels.push(channel);
    }

    const members = this.membersOf(spaceId);
    // Com a máscara, a pessoa só encontra a si mesma nas salas de voz; sem ela, ninguém encontra quem está com a máscara.
    const masked = this.masks.get(userId) !== null;
    const heard = [...this.voice.values()].filter((v) => (masked ? v.userId === userId : !v.hidden));
    return {
      space,
      categories: [...this.categories.values()].filter((c) => c.spaceId === spaceId).sort(byPosition),
      channels: channels.sort(byPosition),
      roles: [...this.roles.values()].filter((r) => r.spaceId === spaceId).sort(byPosition),
      members,
      users: members.flatMap((m) => this.users.get(m.userId) ?? []).map((user) => this.userAsSeenBy(userId, user)),
      voice: heard.filter((v) => permissions[v.channelId] !== undefined).map(toParticipant),
      permissions,
      spacePermissions: this.spacePermissionsFor(userId, spaceId),
      canDelete: space.ownerId === userId || this.isSuperAdmin(userId),
    };
  }

  // ── Voz ────────────────────────────────────────────────────────────────────

  /** Quem está na sala, como os outros veem: quem entrou com a máscara não conta. */
  voiceIn(channelId: Id): VoiceSession[] {
    return this.sessionsIn(channelId).filter((v) => !v.hidden);
  }

  /** Todas as sessões da sala, inclusive as com máscara (para encerrá-las quando o canal acaba). */
  sessionsIn(channelId: Id): VoiceSession[] {
    return [...this.voice.values()].filter((v) => v.channelId === channelId);
  }
}
