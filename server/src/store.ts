// Estado do servidor sobre o PostgreSQL (Prisma).
//
// A estrutura (usuários, espaços, cargos, categorias, canais, membros e conversas
// diretas) é carregada do banco ao iniciar e fica em memória: as checagens de
// permissão rodam a cada evento e precisam ser síncronas. Toda escrita vai
// primeiro ao banco e só depois atualiza a memória. Mensagens não ficam em
// memória: são gravadas e lidas direto do banco. Presença e voz são efêmeras.
//
// Com uma instância só do servidor isso basta; com várias, a memória de cada
// uma precisaria ser invalidada (por exemplo via Redis pub/sub).

import { randomUUID } from 'node:crypto';
import type {
  Attachment,
  Category,
  Channel,
  ChannelKind,
  DirectConversation,
  Id,
  Member,
  MentionCount,
  Message,
  Poll,
  Reaction,
  Role,
  Roulette,
  SoundClip,
  Space,
  SpaceSnapshot,
  UnreadCount,
  User,
  VoiceParticipant,
} from '../../shared/src/models.js';
import type { MessageContext, SignalPayload } from '../../shared/src/protocol.js';
import type { NewPoll, NewRoulette } from '../../shared/src/polls.js';
import { hashToken, type Db } from './db/client.js';
import {
  messageInclude,
  pollOptionInclude,
  replyParentSelect,
  toPoll,
  toRoulette,
  toSound,
  toReactions,
  toAttachment,
  toCategory,
  toChannel,
  toDirect,
  toMember,
  toMessage,
  toRole,
  toSpace,
  toUser,
} from './db/mappers.js';
import { loginKey, normalizeDisplayName } from '../../shared/src/names.js';
import { ALL_PERMISSIONS, DEFAULT_EVERYONE_PERMISSIONS, hasPermission, Permission } from '../../shared/src/permissions.js';
import { searchKey } from '../../shared/src/search.js';
import { hashPin, newSessionToken, verifyPin } from './auth.js';
import { Masks, visibleToMask, type MaskView } from './mask.js';
import { computeChannelPermissions, computeSpacePermissions } from './permissions.js';

const AVATAR_COLORS = ['#2bb39a', '#5b8def', '#b07de0', '#e5a54b', '#e06c75', '#4fb3c8', '#8cbf5a'];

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

/** Um anexo do pedido não existe, é de outra pessoa ou já está em outra mensagem. */
export class AttachmentUnavailableError extends Error {
  constructor() {
    super('Anexo indisponível. Envie o arquivo de novo.');
  }
}

export interface NewAttachment {
  uploaderId: Id;
  fileName: string;
  contentType: string;
  size: number;
  width: number | null;
  height: number | null;
}

/** Quem ganha e quem perde a menção de uma mensagem ao editá-la. */
export interface MentionChanges {
  channelId: Id;
  added: Id[];
  removed: Id[];
}

export type LoginResult =
  | { status: 'ok'; user: User; token: string; created: boolean }
  | { status: 'wrong_pin' }
  | { status: 'reserved_name' };

/** Posição de uma mensagem no histórico (o id desempata o mesmo milissegundo). */
type Cursor = { id: Id; createdAt: Date };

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

  /**
   * O nome de cada conta, o de entrar, como foi digitado ao criá-la. O `User.displayName` é o que os outros veem (o apelido,
   * quando há): é por este que se entra e se reconhece o administrador geral.
   */
  private readonly accountNames = new Map<Id, string>();

  /** Nomes de login (normalizados) com poder total em todos os espaços; vêm de SUPER_ADMIN_NAMES. */
  private superAdminKeys = new Set<string>();

  private constructor(private readonly db: Db) {}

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
      store.track(row);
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

  // ── Usuários ───────────────────────────────────────────────────────────────

  /** Dono do token de sessão, ou `null` se ele não existir. Sessões não expiram. */
  async userForSession(token: string): Promise<User | null> {
    const session = await this.db.session.findUnique({ where: { tokenHash: hashToken(token) } });
    return session ? (this.users.get(session.userId) ?? null) : null;
  }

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

  /** Guarda a conta na memória: o que os outros veem (`users`) e o nome da conta, que é outra coisa quando há apelido. */
  private track(row: Parameters<typeof toUser>[0]): User {
    const user = toUser(row);
    this.users.set(user.id, user);
    this.accountNames.set(user.id, row.displayName);
    return user;
  }

  /** O nome da conta, o de entrar, sem o apelido. */
  accountNameOf(userId: Id): string | null {
    return this.accountNames.get(userId) ?? null;
  }

  /** Se já existe uma conta com esse nome para entrar (maiúsculas, acentos e espaços não importam). O apelido não conta. */
  accountExists(name: string): boolean {
    const key = loginKey(name);
    for (const accountName of this.accountNames.values()) if (loginKey(accountName) === key) return true;
    return false;
  }

  /** Se alguém (que não seja `exceptId`) aparece com esse nome: pelo apelido, ou pelo nome da conta quando não tem apelido. */
  private shownAs(name: string, exceptId?: Id): boolean {
    const key = loginKey(name);
    for (const user of this.users.values()) if (user.id !== exceptId && loginKey(user.displayName) === key) return true;
    return false;
  }

  /** Se alguém usa esse nome como apelido (e não como nome da conta). */
  private nicknameInUse(name: string): boolean {
    const key = loginKey(name);
    for (const user of this.users.values()) {
      if (user.displayName !== this.accountNames.get(user.id) && loginKey(user.displayName) === key) return true;
    }
    return false;
  }

  /**
   * Troca (ou tira, com um nome vazio ou igualzinho ao da conta) o apelido. Fica de fora o nome de outra conta, mesmo de quem
   * tem apelido (o nome de entrar de ninguém serve para se passar por ele), e o apelido de outra pessoa.
   * Devolve o nome que ficou à mostra, ou o motivo de não ter dado.
   */
  async setNickname(userId: Id, raw: string): Promise<{ ok: true; displayName: string } | { ok: false; error: string }> {
    const user = this.users.get(userId);
    const accountName = this.accountNames.get(userId);
    if (!user || accountName === undefined) return { ok: false, error: 'Essa conta não existe mais.' };
    const wanted = normalizeDisplayName(raw);
    // Sem apelido: aparece o nome da conta, com as letras de quando ela foi criada.
    const nickname = wanted === '' || wanted === accountName ? null : wanted;
    const shown = nickname ?? accountName;
    if (this.accountExists(shown) && loginKey(shown) !== loginKey(accountName)) {
      return { ok: false, error: 'Esse nome é de outra pessoa. Escolha outro.' };
    }
    if (this.shownAs(shown, userId)) return { ok: false, error: 'Outra pessoa já usa esse nome. Escolha outro.' };
    await this.db.user.update({ where: { id: userId }, data: { nickname } });
    user.displayName = shown;
    return { ok: true, displayName: shown };
  }

  /**
   * A conta de um robô: criada na primeira vez e reaproveitada depois. Não tem PIN, então ninguém
   * consegue entrar como ela (o nome fica reservado).
   */
  async ensureBot(name: string, avatarColor: string): Promise<User> {
    const loginName = loginKey(name);
    const row =
      (await this.db.user.findUnique({ where: { loginName } })) ??
      (await this.db.user.create({ data: { displayName: name, loginName, avatarColor, isBot: true } }));
    return this.track(row);
  }

  /**
   * Entra com nome e PIN e abre uma sessão nova. Se o nome estiver livre, cria
   * a conta com esse PIN. Espera nome e PIN já validados.
   */
  async login(name: string, pin: string): Promise<LoginResult> {
    const loginName = loginKey(name);
    const existing = await this.db.user.findUnique({ where: { loginName } });
    const token = newSessionToken();

    if (existing) {
      if (!existing.pinHash) return { status: 'reserved_name' };
      if (!(await verifyPin(pin, existing.pinHash))) return { status: 'wrong_pin' };
      await this.db.session.create({ data: { tokenHash: hashToken(token), userId: existing.id } });
      return { status: 'ok', user: this.users.get(existing.id) ?? this.track(existing), token, created: false };
    }

    // O nome de uma conta nova não pode ser o apelido de alguém: dois nomes iguais na lista de pessoas.
    if (this.nicknameInUse(name)) return { status: 'reserved_name' };

    try {
      const row = await this.db.user.create({
        data: {
          displayName: normalizeDisplayName(name),
          loginName,
          pinHash: await hashPin(pin),
          avatarColor: AVATAR_COLORS[this.users.size % AVATAR_COLORS.length],
          sessions: { create: { tokenHash: hashToken(token) } },
        },
      });
      return { status: 'ok', user: this.track(row), token, created: true };
    } catch (err) {
      // Duas pessoas criando o mesmo nome ao mesmo tempo: quem perdeu tenta entrar na conta criada.
      if ((err as { code?: string }).code === 'P2002') return this.login(name, pin);
      throw err;
    }
  }

  /** Acaba a sessão desse token: ele não abre mais o app, e quem o guarda tem que entrar de novo com nome e PIN. */
  async endSession(token: string): Promise<void> {
    await this.db.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  }

  /**
   * Troca o PIN da conta, conferindo o de agora. As sessões abertas em outros lugares acabam (só a de `keepToken` fica):
   * quem trocou o PIN para tirar alguém de dentro da conta espera que isso tire.
   */
  async changePin(userId: Id, currentPin: string, newPin: string, keepToken: string): Promise<'ok' | 'wrong_pin' | 'no_pin'> {
    const row = await this.db.user.findUnique({ where: { id: userId }, select: { pinHash: true } });
    if (!row?.pinHash) return 'no_pin';
    if (!(await verifyPin(currentPin, row.pinHash))) return 'wrong_pin';
    const pinHash = await hashPin(newPin);
    await this.db.$transaction([
      this.db.user.update({ where: { id: userId }, data: { pinHash } }),
      this.db.session.deleteMany({ where: { userId, tokenHash: { not: hashToken(keepToken) } } }),
    ]);
    return 'ok';
  }

  // ── Foto de perfil ─────────────────────────────────────────────────────────

  /** Guarda a foto nova no lugar da anterior e devolve o id dela, que muda a cada troca. */
  async setAvatar(userId: Id, contentType: string, data: Buffer): Promise<Id> {
    const id = randomUUID();
    const fields = { id, contentType, data: new Uint8Array(data) };
    await this.db.avatar.upsert({ where: { userId }, create: { userId, ...fields }, update: fields });
    const user = this.users.get(userId);
    if (user) user.avatarId = id;
    return id;
  }

  async removeAvatar(userId: Id): Promise<void> {
    await this.db.avatar.deleteMany({ where: { userId } });
    const user = this.users.get(userId);
    if (user) user.avatarId = null;
  }

  findAvatar(id: Id): Promise<{ contentType: string; data: Uint8Array } | null> {
    return this.db.avatar.findUnique({ where: { id } });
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
    const accountName = this.accountNames.get(userId);
    return accountName !== undefined && this.superAdminKeys.has(loginKey(accountName));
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
    this.accountNames.delete(userId);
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

    const members = [...this.members.values()].filter((m) => m.spaceId === spaceId);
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

  // ── Conversas diretas ──────────────────────────────────────────────────────

  /** Devolve a conversa entre duas pessoas, criando-a na primeira vez. */
  async directBetween(a: Id, b: Id): Promise<DirectConversation> {
    const cached = [...this.directs.values()].find(
      ({ participantIds: [x, y] }) => (x === a && y === b) || (x === b && y === a),
    );
    if (cached) return cached;

    // O menor id fica em userAId: a restrição única impede o par duplicado.
    const [userAId, userBId] = [a, b].sort();
    const row = await this.db.directConversation.upsert({
      where: { userAId_userBId: { userAId, userBId } },
      create: { userAId, userBId },
      update: {},
    });
    const conversation = this.directs.get(row.id) ?? toDirect(row);
    this.directs.set(conversation.id, conversation);
    return conversation;
  }

  /** A conversa, se ela existir e o usuário participar dela. */
  directFor(userId: Id, conversationId: Id): DirectConversation | null {
    const conversation = this.directs.get(conversationId);
    return conversation?.participantIds.includes(userId) ? conversation : null;
  }

  /** Conversas com pelo menos uma mensagem, da mais recente para a mais antiga. */
  directsFor(userId: Id): DirectConversation[] {
    return [...this.directs.values()]
      .filter((c) => c.lastMessageAt !== null && c.participantIds.includes(userId))
      .sort((a, b) => b.lastMessageAt!.localeCompare(a.lastMessageAt!));
  }

  /**
   * A conversa como a pessoa a vê: com a máscara, a data é a da última mensagem visível (a hora de uma mensagem escondida
   * não aparece), ou `null` se não há nenhuma.
   */
  async directAsSeenBy(userId: Id, conversation: DirectConversation): Promise<DirectConversation> {
    const view = this.maskViewOf(userId);
    if (!view || !conversation.lastMessageAt || Date.parse(conversation.lastMessageAt) < view.since.getTime()) return conversation;
    const last = await this.db.message.findFirst({
      where: { directId: conversation.id, ...visibleToMask(view) },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return { ...conversation, lastMessageAt: last?.createdAt.toISOString() ?? null };
  }

  /** As conversas diretas de quem pede. Com a máscara, só as que têm algo que a pessoa pode ver, nessa ordem. */
  async visibleDirectsFor(userId: Id): Promise<DirectConversation[]> {
    const all = this.directsFor(userId);
    if (!this.masks.get(userId)) return all;
    const seen = await Promise.all(all.map((conversation) => this.directAsSeenBy(userId, conversation)));
    return seen.filter((c) => c.lastMessageAt !== null).sort((a, b) => b.lastMessageAt!.localeCompare(a.lastMessageAt!));
  }

  // ── Mensagens ──────────────────────────────────────────────────────────────

  private targetWhere(targetId: Id) {
    return this.directs.has(targetId) ? { directId: targetId } : { channelId: targetId };
  }

  /** Antes (`older`) ou depois (`newer`) de uma posição, desempatando pelo id. */
  private static beyond(cursor: Cursor, direction: 'older' | 'newer') {
    const cmp = direction === 'older' ? 'lt' : 'gt';
    return { OR: [{ createdAt: { [cmp]: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { [cmp]: cursor.id } }] };
  }

  /** Até `take` mensagens a partir do cursor, em ordem cronológica. Sem cursor, as mais recentes. */
  private async page(targetId: Id, cursor: Cursor | null, direction: 'older' | 'newer', take: number, view: MaskView | null) {
    const order = direction === 'older' ? 'desc' : 'asc';
    const rows = await this.db.message.findMany({
      // O filtro da máscara vai na própria consulta: assim uma página incompleta continua querendo dizer "chegou ao começo".
      where: { ...this.targetWhere(targetId), ...(cursor && Store.beyond(cursor, direction)), AND: [visibleToMask(view)] },
      orderBy: [{ createdAt: order }, { id: order }],
      take,
      include: messageInclude,
    });
    return this.toMessages(direction === 'older' ? rows.reverse() : rows);
  }

  /** Converte as linhas em mensagens, buscando de uma vez só as mensagens respondidas. */
  private async toMessages(rows: Parameters<typeof toMessage>[0][]): Promise<Message[]> {
    const ids = [...new Set(rows.flatMap((row) => (row.replyToId ? [row.replyToId] : [])))];
    const parents = ids.length > 0 ? await this.db.message.findMany({ where: { id: { in: ids } }, select: replyParentSelect }) : [];
    const byId = new Map(parents.map((parent) => [parent.id, parent]));
    return rows.map((row) => toMessage(row, byId));
  }

  private async cursorOf(messageId: Id): Promise<Cursor | null> {
    return this.db.message.findUnique({ where: { id: messageId }, select: { id: true, createdAt: true } });
  }

  /**
   * Mensagens de um canal ou conversa em ordem cronológica: as mais recentes,
   * as anteriores a `before` ou as seguintes a `after`.
   */
  async history(
    targetId: Id,
    { before, after }: { before?: Id; after?: Id } = {},
    limit = 50,
    view: MaskView | null = null,
  ): Promise<Message[]> {
    if (after) {
      const cursor = await this.cursorOf(after);
      return cursor ? this.page(targetId, cursor, 'newer', limit, view) : [];
    }
    const cursor = before ? await this.cursorOf(before) : null;
    if (before && !cursor) return [];
    return this.page(targetId, cursor, 'older', limit, view);
  }

  /** A mensagem com até `size` vizinhas, metade de cada lado, e se o histórico acaba antes ou depois. */
  async context(message: Message, size = 50, view: MaskView | null = null): Promise<Omit<MessageContext, 'channelId'>> {
    const cursor = { id: message.id, createdAt: new Date(message.createdAt) };
    const half = Math.floor(size / 2);
    // Uma a mais de cada lado só para saber se o histórico continua.
    const [older, newer] = await Promise.all([
      this.page(message.channelId, cursor, 'older', half + 1, view),
      this.page(message.channelId, cursor, 'newer', half + 1, view),
    ]);
    return {
      messages: [...older.slice(-half), message, ...newer.slice(0, half)],
      reachedStart: older.length <= half,
      reachedEnd: newer.length <= half,
    };
  }

  /**
   * Busca da mais recente para a mais antiga. Todas as palavras precisam
   * aparecer no texto normalizado (sem acentos, minúsculo).
   */
  async search(
    where: { channelIds?: Id[]; directId?: Id; words: string[]; authorId?: Id; has?: 'image' | 'file' | 'link'; before?: Id },
    limit = 25,
    view: MaskView | null = null,
  ): Promise<{ messages: Message[]; total: number }> {
    const filter = {
      ...(where.directId ? { directId: where.directId } : { channelId: { in: where.channelIds ?? [] } }),
      ...(where.authorId && { authorId: where.authorId }),
      // Imagem tem dimensões; arquivo, não.
      ...(where.has === 'image' && { attachments: { some: { width: { not: null }, expiredAt: null } } }),
      ...(where.has === 'file' && { attachments: { some: { width: null, expiredAt: null } } }),
      AND: [
        visibleToMask(view),
        // O Prisma passa `contains` direto para o LIKE: sem escape, "%" e "_" seriam curingas.
        ...where.words.map((word) => ({ searchText: { contains: word.replace(/[\\%_]/g, '\\$&') } })),
        ...(where.has === 'link'
          ? [{ OR: [{ searchText: { contains: 'http://' } }, { searchText: { contains: 'https://' } }] }]
          : []),
      ],
    };
    const cursor = where.before ? await this.cursorOf(where.before) : null;
    const [total, rows] = await Promise.all([
      this.db.message.count({ where: filter }),
      this.db.message.findMany({
        where: { ...filter, ...(cursor && Store.beyond(cursor, 'older')) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: messageInclude,
      }),
    ]);
    return { total, messages: await this.toMessages(rows) };
  }

  /**
   * Horário estritamente crescente para mensagens. O banco guarda milissegundos;
   * duas mensagens no mesmo milissegundo empatariam e o desempate pelo id (UUID
   * aleatório) poderia inverter a ordem no histórico.
   */
  private nextMessageTime(): Date {
    this.lastMessageTime = Math.max(Date.now(), this.lastMessageTime + 1);
    return new Date(this.lastMessageTime);
  }
  private lastMessageTime = 0;

  /**
   * Grava a mensagem com os anexos (já enviados por `authorId` e ainda soltos)
   * e as menções de canal, tudo ou nada.
   */
  async addMessage(
    targetId: Id,
    authorId: Id,
    content: string,
    {
      attachmentIds = [],
      mentions = [],
      replyToId = null,
      poll,
      roulette,
    }: { attachmentIds?: Id[]; mentions?: Id[]; replyToId?: Id | null; poll?: NewPoll; roulette?: NewRoulette } = {},
  ): Promise<Message> {
    const createdAt = this.nextMessageTime();
    const direct = this.directs.get(targetId);
    const row = await this.db.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
          ...(direct ? { directId: targetId } : { channelId: targetId }),
          authorId,
          content,
          searchText: searchKey(content),
          createdAt,
          replyToId,
          ...(poll && {
            poll: {
              create: {
                multiple: poll.multiple,
                options: { create: poll.options.map((text, position) => ({ text, position })) },
              },
            },
          }),
          ...(roulette && { roulette: { create: { options: roulette.options } } }),
        },
      });
      for (const [position, id] of attachmentIds.entries()) {
        const { count } = await tx.attachment.updateMany({
          where: { id, uploaderId: authorId, messageId: null },
          data: { messageId: message.id, position },
        });
        if (count !== 1) throw new AttachmentUnavailableError();
      }
      if (mentions.length > 0) {
        await tx.mention.createMany({ data: mentions.map((userId) => ({ messageId: message.id, userId, channelId: targetId })) });
      }
      if (direct) await tx.directConversation.update({ where: { id: targetId }, data: { lastMessageAt: createdAt } });
      return tx.message.findUniqueOrThrow({ where: { id: message.id }, include: messageInclude });
    });
    if (direct) direct.lastMessageAt = createdAt.toISOString();
    return (await this.toMessages([row]))[0];
  }

  async findMessage(messageId: Id): Promise<Message | null> {
    const row = await this.db.message.findUnique({ where: { id: messageId }, include: messageInclude });
    return row ? (await this.toMessages([row]))[0] : null;
  }

  /** Quem escreveu a mensagem `messageId`, se ela está neste canal ou conversa (só dá para responder a algo do mesmo lugar). */
  async authorOfMessageIn(targetId: Id, messageId: Id): Promise<Id | null> {
    const row = await this.db.message.findFirst({ where: { id: messageId, ...this.targetWhere(targetId) }, select: { authorId: true } });
    return row?.authorId ?? null;
  }

  // ── Quadro de som ──────────────────────────────────────────────────────────

  /** Os sons do espaço, do mais antigo ao mais novo. */
  async soundsOf(spaceId: Id): Promise<SoundClip[]> {
    return (await this.db.soundClip.findMany({ where: { spaceId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map(toSound);
  }

  soundCount(spaceId: Id): Promise<number> {
    return this.db.soundClip.count({ where: { spaceId } });
  }

  /** Quanto espaço os sons ocupam, em bytes (entra na cota de espaço do servidor). */
  async soundBytes(): Promise<number> {
    const { _sum } = await this.db.soundClip.aggregate({ _sum: { size: true } });
    return _sum.size ?? 0;
  }

  async findSound(id: Id): Promise<SoundClip | null> {
    const row = await this.db.soundClip.findUnique({ where: { id } });
    return row ? toSound(row) : null;
  }

  async createSound(input: Pick<SoundClip, 'spaceId' | 'uploaderId' | 'name' | 'emoji' | 'contentType' | 'size'>): Promise<SoundClip> {
    return toSound(await this.db.soundClip.create({ data: input }));
  }

  async deleteSound(id: Id): Promise<void> {
    await this.db.soundClip.deleteMany({ where: { id } });
  }

  // ── Mensagens fixadas ──────────────────────────────────────────────────────

  /** As mensagens fixadas do canal ou da conversa, da fixação mais recente para a mais antiga. */
  async pinnedMessages(targetId: Id, limit: number, view: MaskView | null = null): Promise<Message[]> {
    const rows = await this.db.message.findMany({
      where: { ...this.targetWhere(targetId), pinnedAt: { not: null }, AND: [visibleToMask(view)] },
      orderBy: [{ pinnedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: messageInclude,
    });
    return this.toMessages(rows);
  }

  /**
   * Fixa a mensagem, ou desafixa. Fixar o que já está fixado não muda nada (nem a hora). Devolve `full` se o lugar já tem
   * `max` fixadas, ou a mensagem atualizada.
   */
  async setPinned(message: Message, userId: Id, pinned: boolean, max: number): Promise<Message | 'full'> {
    if (pinned && message.pinnedAt === null) {
      const count = await this.db.message.count({ where: { ...this.targetWhere(message.channelId), pinnedAt: { not: null } } });
      if (count >= max) return 'full';
    }
    if (pinned === (message.pinnedAt !== null)) return message;
    const row = await this.db.message.update({
      where: { id: message.id },
      data: pinned ? { pinnedAt: new Date(), pinnedById: userId } : { pinnedAt: null, pinnedById: null },
      include: messageInclude,
    });
    return (await this.toMessages([row]))[0];
  }

  // ── Enquetes e roletas ─────────────────────────────────────────────────────

  async pollOf(messageId: Id): Promise<Poll | null> {
    const row = await this.db.poll.findUnique({ where: { messageId }, include: { options: pollOptionInclude } });
    return row ? toPoll(row) : null;
  }

  /**
   * Vota na opção, ou tira o voto se já era dele. Numa enquete de uma resposta só, votar noutra opção troca o voto.
   * Devolve a enquete atualizada, ou o motivo de não ter votado (`closed`: já encerrada; `unknown`: a opção não é desta enquete).
   */
  async toggleVote(messageId: Id, optionId: Id, userId: Id): Promise<Poll | 'closed' | 'unknown'> {
    const changed = await this.db.$transaction(async (tx) => {
      // Trava a enquete: dois votos do mesmo usuário (duas abas) entram um de cada vez e não deixam duas respostas numa enquete de uma só.
      await tx.$queryRaw`SELECT 1 FROM "Poll" WHERE "messageId" = ${messageId} FOR UPDATE`;
      const poll = await tx.poll.findUnique({ where: { messageId }, include: { options: { select: { id: true } } } });
      if (!poll || !poll.options.some((o) => o.id === optionId)) return 'unknown' as const;
      if (poll.closedAt) return 'closed' as const;
      const ids = poll.options.map((o) => o.id);
      const key = { optionId_userId: { optionId, userId } };
      if (await tx.pollVote.findUnique({ where: key })) {
        await tx.pollVote.delete({ where: key });
      } else {
        if (!poll.multiple) await tx.pollVote.deleteMany({ where: { userId, optionId: { in: ids } } });
        await tx.pollVote.create({ data: { optionId, userId } });
      }
      return 'ok' as const;
    });
    if (changed !== 'ok') return changed;
    return (await this.pollOf(messageId))!;
  }

  /** Encerra a enquete (de novo não faz diferença). Devolve a enquete atualizada, ou `null` se ela não existe. */
  async closePoll(messageId: Id): Promise<Poll | null> {
    const { count } = await this.db.poll.updateMany({ where: { messageId, closedAt: null }, data: { closedAt: new Date() } });
    if (count === 0 && !(await this.db.poll.findUnique({ where: { messageId }, select: { messageId: true } }))) return null;
    return this.pollOf(messageId);
  }

  /**
   * Grava o resultado da roleta, uma vez só: `pick(n)` escolhe uma posição entre `n` opções. Se alguém já girou (ou girou
   * ao mesmo tempo), não muda nada e devolve `already`. `unknown`: a mensagem não é uma roleta.
   */
  async spinRoulette(messageId: Id, userId: Id, pick: (count: number) => number): Promise<Roulette | 'already' | 'unknown'> {
    const row = await this.db.roulette.findUnique({ where: { messageId } });
    if (!row) return 'unknown';
    if (row.resultIndex !== null) return 'already';
    const { count } = await this.db.roulette.updateMany({
      where: { messageId, resultIndex: null },
      data: { resultIndex: pick(row.options.length), spunAt: new Date(), spunById: userId },
    });
    if (count === 0) return 'already';
    return toRoulette(await this.db.roulette.findUniqueOrThrow({ where: { messageId } }));
  }

  // ── Reações ────────────────────────────────────────────────────────────────

  /** As reações de uma mensagem, agrupadas por emoji. */
  async reactionsOf(messageId: Id): Promise<Reaction[]> {
    return toReactions(await this.db.reaction.findMany({ where: { messageId }, orderBy: { createdAt: 'asc' }, select: { emoji: true, userId: true } }));
  }

  /**
   * Reage com o emoji, ou tira a reação se já existia. Um emoji novo não entra se a mensagem já tem `maxKinds`
   * emojis diferentes (`full`).
   */
  async toggleReaction(messageId: Id, userId: Id, emoji: string, maxKinds: number): Promise<'added' | 'removed' | 'full'> {
    return this.db.$transaction(async (tx) => {
      const key = { messageId_userId_emoji: { messageId, userId, emoji } };
      if (await tx.reaction.findUnique({ where: key })) {
        await tx.reaction.delete({ where: key });
        return 'removed';
      }
      const known = await tx.reaction.findFirst({ where: { messageId, emoji }, select: { emoji: true } });
      if (!known) {
        const kinds = await tx.reaction.findMany({ where: { messageId }, distinct: ['emoji'], select: { emoji: true } });
        if (kinds.length >= maxKinds) return 'full';
      }
      await tx.reaction.create({ data: { messageId, userId, emoji } });
      return 'added';
    });
  }

  async editMessage(messageId: Id, content: string, mentions?: MentionChanges): Promise<Message> {
    const [row] = await this.db.$transaction([
      this.db.message.update({
        where: { id: messageId },
        data: { content, searchText: searchKey(content), editedAt: new Date() },
        include: messageInclude,
      }),
      this.db.mention.deleteMany({ where: { messageId, userId: { in: mentions?.removed ?? [] } } }),
      this.db.mention.createMany({
        data: (mentions?.added ?? []).map((userId) => ({ messageId, userId, channelId: mentions!.channelId })),
        skipDuplicates: true,
      }),
    ]);
    return (await this.toMessages([row]))[0];
  }

  /** Apaga a mensagem; anexos e menções vão junto (os arquivos dos anexos ficam com quem chamou). */
  async deleteMessage(messageId: Id): Promise<void> {
    await this.db.message.delete({ where: { id: messageId } });
  }

  // ── Anexos ─────────────────────────────────────────────────────────────────

  /** Registra um anexo ainda solto (sem mensagem). Grave o arquivo depois disso. */
  async createAttachment(input: NewAttachment): Promise<Attachment> {
    return toAttachment(await this.db.attachment.create({ data: input }));
  }

  /** Quanto espaço os anexos já ocupam, em bytes (para a cota de espaço do servidor). Os já apagados não contam. */
  async attachmentBytes(): Promise<number> {
    const { _sum } = await this.db.attachment.aggregate({ _sum: { size: true }, where: { expiredAt: null } });
    return _sum.size ?? 0;
  }

  async discardAttachment(id: Id): Promise<void> {
    await this.db.attachment.deleteMany({ where: { id } });
  }

  /** Anexo já publicado numa mensagem; os soltos e os que passaram do prazo não são servidos. */
  async publishedAttachment(id: Id): Promise<Attachment | null> {
    const row = await this.db.attachment.findFirst({ where: { id, messageId: { not: null }, expiredAt: null } });
    return row ? toAttachment(row) : null;
  }

  // ── Mensagens não lidas ────────────────────────────────────────────────────

  /** Canais de texto que a pessoa enxerga, nos espaços dela, e as conversas diretas de que participa. */
  private readablePlaces(userId: Id): { channels: Channel[]; directIds: Id[] } {
    const spaceIds = new Set(this.spacesForUser(userId).map((space) => space.id));
    const channels = [...this.channels.values()].filter(
      (channel) =>
        channel.kind === 'text' &&
        spaceIds.has(channel.spaceId) &&
        hasPermission(this.permissionsFor(userId, channel), Permission.VIEW_CHANNEL),
    );
    const directIds = [...this.directs.values()].filter((c) => c.participantIds.includes(userId)).map((c) => c.id);
    return { channels, directIds };
  }

  /**
   * Quantas mensagens de outras pessoas há depois do ponto em que a pessoa leu cada lugar. Um lugar que ela
   * ainda nunca marcou como lido (canal criado depois, conversa nova) conta a partir de quando ela entrou no
   * espaço ou de quando a conversa começou; os lugares que já existiam na migração começam com tudo lido.
   */
  async unreadCounts(userId: Id): Promise<UnreadCount[]> {
    const { channels, directIds } = this.readablePlaces(userId);
    const channelIds = channels.map((c) => c.id);
    if (channelIds.length + directIds.length === 0) return [];
    const spaceOf = new Map<Id, Id | null>([...channels.map((c): [Id, Id | null] => [c.id, c.spaceId]), ...directIds.map((id): [Id, null] => [id, null])]);
    const rows = await this.db.$queryRaw<{ id: string; count: number }[]>`
      SELECT p.id, COUNT(*)::int AS count
      FROM (
        SELECT c."id" AS id, mem."joinedAt" AS since
        FROM "Channel" c
        JOIN "Member" mem ON mem."spaceId" = c."spaceId" AND mem."userId" = ${userId}
        WHERE c."id" = ANY(${channelIds}::text[])
        UNION ALL
        SELECT d."id" AS id, d."createdAt" AS since
        FROM "DirectConversation" d
        WHERE d."id" = ANY(${directIds}::text[])
      ) p
      LEFT JOIN "ReadState" r ON r."userId" = ${userId} AND r."channelId" = p.id
      -- Sem COALESCE no JOIN: com ele o banco não usa os índices de Message e varre a tabela toda a cada conexão.
      JOIN "Message" m ON m."channelId" = p.id OR m."directId" = p.id
      WHERE m."createdAt" > COALESCE(r."lastReadAt", p.since)
        AND m."authorId" <> ${userId}
      GROUP BY p.id`;
    return rows.map(({ id, count }) => ({ channelId: id, spaceId: spaceOf.get(id) ?? null, count }));
  }

  /** A pessoa leu o lugar até agora. */
  async markRead(userId: Id, channelId: Id): Promise<void> {
    const lastReadAt = new Date();
    await this.db.readState.upsert({
      where: { userId_channelId: { userId, channelId } },
      create: { userId, channelId, lastReadAt },
      update: { lastReadAt },
    });
  }

  /** Quem recebe um aviso de não lida quando `authorId` escreve neste canal (quem o enxerga) ou conversa. */
  unreadRecipients(targetId: Id, authorId: Id): Id[] {
    const direct = this.directs.get(targetId);
    if (direct) return direct.participantIds.filter((id) => id !== authorId);
    const channel = this.channels.get(targetId);
    if (!channel) return [];
    return [...this.members.values()]
      .filter((member) => member.spaceId === channel.spaceId && member.userId !== authorId)
      .filter((member) => !this.users.get(member.userId)?.isBot)
      .filter((member) => hasPermission(this.permissionsFor(member.userId, channel), Permission.VIEW_CHANNEL))
      .map((member) => member.userId);
  }

  // ── Menções ────────────────────────────────────────────────────────────────

  /** Menções não vistas do usuário, por canal. */
  async mentionCounts(userId: Id): Promise<MentionCount[]> {
    const groups = await this.db.mention.groupBy({ by: ['channelId'], where: { userId }, _count: { _all: true } });
    return groups.flatMap(({ channelId, _count }) => {
      const channel = this.channels.get(channelId);
      return channel ? [{ channelId, spaceId: channel.spaceId, count: _count._all }] : [];
    });
  }

  async mentionCount(userId: Id, channelId: Id): Promise<number> {
    return this.db.mention.count({ where: { userId, channelId } });
  }

  /** Quem tem menção não vista nesta mensagem. */
  async mentionedIn(messageId: Id): Promise<Id[]> {
    const rows = await this.db.mention.findMany({ where: { messageId }, select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  /** Quem tem menção não vista neste canal. */
  async mentionedInChannel(channelId: Id): Promise<Id[]> {
    const rows = await this.db.mention.findMany({ where: { channelId }, distinct: ['userId'], select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  async clearMentions(userId: Id, channelId: Id): Promise<void> {
    await this.db.mention.deleteMany({ where: { userId, channelId } });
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
