// As contas: entrar com nome e PIN, sessões, apelido e as contas dos robôs.

import type { Id, User } from '../../../shared/src/models.js';
import { loginKey, normalizeDisplayName, normalizeNote } from '../../../shared/src/names.js';
import { hashPin, newSessionToken, verifyPin } from '../auth.js';
import { hashToken, type Db } from '../db/client.js';
import { toUser } from '../db/mappers.js';

const AVATAR_COLORS = ['#2bb39a', '#5b8def', '#b07de0', '#e5a54b', '#e06c75', '#4fb3c8', '#8cbf5a'];

export type LoginResult =
  | { status: 'ok'; user: User; token: string; created: boolean }
  | { status: 'wrong_pin' }
  | { status: 'reserved_name' };

export class AccountStore {
  /**
   * O nome de cada conta, o de entrar, como foi digitado ao criá-la. O `User.displayName` é o que os outros veem (o apelido,
   * quando há): é por este que se entra e se reconhece o administrador geral.
   */
  private readonly names = new Map<Id, string>();

  constructor(
    private readonly db: Db,
    private readonly users: Map<Id, User>,
  ) {}

  /** Dono do token de sessão, ou `null` se ele não existir. Sessões não expiram. */
  async userForSession(token: string): Promise<User | null> {
    const session = await this.db.session.findUnique({ where: { tokenHash: hashToken(token) } });
    return session ? (this.users.get(session.userId) ?? null) : null;
  }

  /** Guarda a conta na memória: o que os outros veem (`users`) e o nome da conta, que é outra coisa quando há apelido. */
  track(row: Parameters<typeof toUser>[0]): User {
    const user = toUser(row);
    this.users.set(user.id, user);
    this.names.set(user.id, row.displayName);
    return user;
  }

  /** O nome da conta, o de entrar, sem o apelido. */
  nameOf(userId: Id): string | null {
    return this.names.get(userId) ?? null;
  }

  /** Se já existe uma conta com esse nome para entrar (maiúsculas, acentos e espaços não importam). O apelido não conta. */
  exists(name: string): boolean {
    const key = loginKey(name);
    for (const accountName of this.names.values()) if (loginKey(accountName) === key) return true;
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
      if (user.displayName !== this.names.get(user.id) && loginKey(user.displayName) === key) return true;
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
    const accountName = this.names.get(userId);
    if (!user || accountName === undefined) return { ok: false, error: 'Essa conta não existe mais.' };
    const wanted = normalizeDisplayName(raw);
    // Sem apelido: aparece o nome da conta, com as letras de quando ela foi criada.
    const nickname = wanted === '' || wanted === accountName ? null : wanted;
    const shown = nickname ?? accountName;
    if (this.exists(shown) && loginKey(shown) !== loginKey(accountName)) {
      return { ok: false, error: 'Esse nome é de outra pessoa. Escolha outro.' };
    }
    if (this.shownAs(shown, userId)) return { ok: false, error: 'Outra pessoa já usa esse nome. Escolha outro.' };
    await this.db.user.update({ where: { id: userId }, data: { nickname } });
    user.displayName = shown;
    return { ok: true, displayName: shown };
  }

  /** Troca (ou tira, se vazio) o recado embaixo do nome. Devolve o que ficou. */
  async setNote(userId: Id, raw: string): Promise<string | null> {
    const note = normalizeNote(raw);
    await this.db.user.update({ where: { id: userId }, data: { note } });
    const user = this.users.get(userId);
    if (user) user.note = note;
    return note;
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

  /** A conta foi excluída: esquece o nome dela. */
  forget(userId: Id): void {
    this.names.delete(userId);
  }
}
