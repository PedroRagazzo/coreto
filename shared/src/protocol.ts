// Contrato dos eventos socket.io. Servidor e cliente tipam o socket com estas interfaces.

import type { DrawChunk } from './stream-drawing.js';
import type { AccountMask } from './mask.js';
import type {
  Attachment,
  Channel,
  ChannelKind,
  DirectConversation,
  Id,
  Member,
  LinkPreview,
  MentionCount,
  Message,
  Poll,
  PresenceStatus,
  Reaction,
  Roulette,
  SoundClip,
  Space,
  UnreadCount,
  SpaceSnapshot,
  User,
  VoiceParticipant,
} from './models.js';

export type Ack<T> = { ok: true; data: T } | { ok: false; error: string };

export const MAX_MESSAGE_LENGTH = 2000;
/** O que cabe guardado: com as menções em `<@id>` (uns 40 caracteres cada), a mensagem ocupa mais do que o digitado. */
export const MAX_STORED_MESSAGE_LENGTH = MAX_MESSAGE_LENGTH * 4;
/** Mensagens por página do histórico; uma página menor que isso significa que chegou ao começo. */
export const HISTORY_PAGE_SIZE = 50;

// ── Anexos (HTTP POST /uploads) ──────────────────────────────────────────────
// O corpo é o arquivo cru; `Authorization: Bearer <token>` e `X-File-Name`
// (codificado com encodeURIComponent). Depois, o id vai em `message:send`.

/** Tamanho máximo de qualquer anexo (imagem ou outro arquivo). */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** Até este tamanho o servidor confere se o arquivo é uma imagem e lê as dimensões; acima, é só um arquivo. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
/** Depois de quantos dias o servidor apaga o arquivo de um anexo (a mensagem fica, com um aviso no lugar). */
export const ATTACHMENT_RETENTION_DAYS = 20;
/** Mensagens fixadas ao mesmo tempo num canal ou numa conversa. */
export const MAX_PINS_PER_CHANNEL = 50;
/** As imagens que aparecem na conversa; qualquer outro anexo é um arquivo para baixar. */
export const ATTACHMENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
/** Tipo guardado de um arquivo que não é imagem: o servidor nunca confia no tipo que o navegador declarou. */
export const FILE_CONTENT_TYPE = 'application/octet-stream';

export type UploadResponse = { ok: true; attachment: Attachment } | { ok: false; error: string };

// Envio em pedaços: arquivos maiores que UPLOAD_CHUNK_BYTES vão em vários POST /uploads. O proxy na frente do servidor
// (Traefik) corta qualquer pedido que leve mais de 60 s para chegar, e um arquivo de 40 MB passa disso para quem tem
// upload abaixo de ~5 Mb/s; em pedaços pequenos cada pedido leva poucos segundos. Cada pedaço traz, além dos cabeçalhos
// acima, `X-Upload-Id` (um UUID escolhido por quem envia), `X-Upload-Offset` (onde o pedaço começa) e `X-Upload-Total`
// (o tamanho do arquivo). Sem `X-Upload-Id` o POST é um envio único, como sempre foi.

/** O tamanho dos pedaços que o site envia: 2 MB levam ~30 s mesmo com 0,5 Mb/s de upload. */
export const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
/** O maior pedaço que o servidor aceita (o site manda `UPLOAD_CHUNK_BYTES`). */
export const MAX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Resposta a um pedaço: `received` = quantos bytes do arquivo o servidor já tem (200, falta mais); com `attachment`, o
 * último pedaço chegou e o anexo existe (201). Um pedaço fora de ordem (409) traz em `received` de onde continuar.
 */
export type UploadChunkResponse =
  | { ok: true; received: number }
  | { ok: true; attachment: Attachment }
  | { ok: false; error: string; received?: number };

/** Resposta de POST /sounds (o envio de um som para o quadro de som). */
export type SoundUploadResponse = { ok: true; clip: SoundClip } | { ok: false; error: string };

// ── Login (HTTP POST /login) ─────────────────────────────────────────────────
// O socket.io só aceita conexões com o token de sessão devolvido aqui.

export interface LoginRequest {
  name: string;
  /** Exatamente 4 dígitos. */
  pin: string;
}

/** `locked`: PIN errado demais neste nome. `rate_limited`: pedidos demais deste endereço (ou contas novas demais). */
export type LoginErrorCode = 'invalid_input' | 'wrong_pin' | 'reserved_name' | 'locked' | 'rate_limited';

export type LoginResponse =
  | { ok: true; token: string; user: User; created: boolean }
  | { ok: false; code: LoginErrorCode; error: string };

/** Código em `err.data.code` quando o socket.io recusa a conexão. */
export const INVALID_SESSION = 'invalid_session';

export type SelectableStatus = Exclude<PresenceStatus, 'offline'>;

// Formatos serializáveis de WebRTC, sem depender da lib DOM no servidor.
export interface SessionDescription {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface IceCandidate {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type SignalPayload =
  | { kind: 'description'; description: SessionDescription }
  | { kind: 'candidate'; candidate: IceCandidate }
  /**
   * Ids dos fluxos de câmera e de tela de quem envia, mandados ao abrir a
   * conexão: é assim que quem recebe distingue um vídeo do outro.
   */
  | { kind: 'media'; camera: string; screen: string };

/** Uma música da fila do bot de música. */
export interface MusicTrackInfo {
  /** Identifica a música na fila (para tirá-la de lá). */
  id: string;
  title: string;
  artist: string | null;
  /** Em segundos; `null` quando não se sabe. */
  durationSeconds: number | null;
  /** Nome de quem pediu. */
  requestedBy: string;
}

/** O que fazer quando a música acaba: nada (`off`), tocar a mesma de novo (`one`) ou recomeçar a fila (`all`). */
export type MusicRepeat = 'off' | 'one' | 'all';

/** O que o bot de música está fazendo na sala de voz; chega a quem está nela. */
export interface MusicState {
  channelId: Id;
  /** A que está tocando, com o ponto em que está; `null` com a fila parada. */
  current: (MusicTrackInfo & { positionMs: number }) | null;
  paused: boolean;
  /** 0 a 150; 100 é o volume normal. */
  volume: number;
  queue: MusicTrackInfo[];
  /** Último problema ao tocar (ex.: vídeo privado); some quando a próxima música começa. */
  notice: string | null;
  repeat: MusicRepeat;
  /** Quem da sala já votou para pular a música de agora. */
  skipVoters: Id[];
  /** Quantos votos pulam a música (a metade da sala mais um; com até duas pessoas, um só). */
  skipNeeded: number;
}

export type MusicControl =
  | { action: 'skip' | 'pause' | 'resume' | 'stop' | 'clear' | 'shuffle' }
  | { action: 'remove' | 'top'; id: string }
  | { action: 'volume'; volume: number }
  | { action: 'repeat'; mode: MusicRepeat }
  /** Vai para um ponto da música que está tocando. */
  | { action: 'seek'; seconds: number };

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface VoiceJoinResult {
  /** Quem já estava na sala; quem entra inicia a negociação com cada um. */
  peers: Id[];
  iceServers: IceServer[];
  /** A retransmissão de reserva, para a conexão que não se firma com a principal. */
  fallbackIceServers?: IceServer[];
  /** `relay` força o áudio a passar pelo TURN (útil para testar o TURN). */
  iceTransportPolicy: 'all' | 'relay';
  /** O servidor tem um servidor de mídia (SFU) para as transmissões de tela; sem ele, a tela vai pela malha P2P. */
  sfu: boolean;
}

/** Acesso à sala do servidor de mídia (LiveKit) da chamada em que você está. */
export interface SfuAccess {
  /** Endereço wss:// do servidor de mídia. */
  url: string;
  token: string;
}

/** Onde buscar: todos os canais de texto que você vê num espaço, ou uma conversa direta. */
export type SearchScope = { spaceId: Id } | { directId: Id };

export interface SearchRequest {
  scope: SearchScope;
  /** Palavras que precisam aparecer (todas), sem diferenciar acentos nem maiúsculas. */
  text?: string;
  authorId?: Id;
  /** Só com `scope.spaceId`: limita a um canal. */
  channelId?: Id;
  has?: 'image' | 'file' | 'link';
  /** Próxima página: resultados mais antigos que esta mensagem. */
  before?: Id;
}

export interface SearchResult {
  /** Da mais recente para a mais antiga. */
  messages: Message[];
  /** Total de resultados (todas as páginas). */
  total: number;
}

/** Mensagens em volta de uma, para pular até ela (resultado de busca). */
export interface MessageContext {
  channelId: Id;
  /** Em ordem cronológica, com a mensagem pedida no meio. */
  messages: Message[];
  /** Não há nada antes / depois do que veio. */
  reachedStart: boolean;
  reachedEnd: boolean;
}

export interface DirectConversationPayload {
  conversation: DirectConversation;
  /** Os dois participantes, para o cliente conhecer nome, cor e status. */
  users: User[];
}

export interface ChannelCreatedPayload {
  channel: Channel;
  /** Permissões efetivas de quem recebe o evento no canal novo. */
  permissions: number;
}

export interface CreateChannelRequest {
  spaceId: Id;
  categoryId: Id | null;
  name: string;
  kind: ChannelKind;
}

/** Só os campos presentes são alterados. O tópico vale só para canais de texto. */
export interface UpdateChannelRequest {
  channelId: Id;
  name?: string;
  topic?: string | null;
  categoryId?: Id | null;
  /** Guarda os arquivos e fotos do canal para sempre (só canal de texto). */
  keepFiles?: boolean;
}

// `channelId` em history/send/typing aceita um canal de texto ou uma conversa direta.
export interface ClientToServerEvents {
  'space:join': (spaceId: Id, ack: (res: Ack<SpaceSnapshot>) => void) => void;
  'space:create': (req: { name: string }, ack: (res: Ack<Space>) => void) => void;
  /** Renomeia o espaço; exige ADMINISTRATOR (o dono tem). */
  'space:update': (req: { spaceId: Id; name: string }, ack: (res: Ack<Space>) => void) => void;
  /**
   * Dá, troca ou tira a etiqueta de um membro (o texto ao lado do nome, como o "ROBÔ"); exige ADMINISTRATOR no espaço.
   * `tag: null` tira. Vale para qualquer membro, inclusive robôs.
   */
  'member:tag': (req: { spaceId: Id; userId: Id; tag: string | null; color?: string | null }, ack: (res: Ack<Member>) => void) => void;
  /** Apaga o espaço com tudo dentro; só o dono. */
  'space:delete': (req: { spaceId: Id }, ack: (res: Ack<null>) => void) => void;
  'channel:create': (req: CreateChannelRequest, ack: (res: Ack<ChannelCreatedPayload>) => void) => void;
  'channel:update': (req: UpdateChannelRequest, ack: (res: Ack<Channel>) => void) => void;
  /** Apaga o canal e todas as mensagens dele. */
  'channel:delete': (req: { channelId: Id }, ack: (res: Ack<null>) => void) => void;
  'dm:open': (req: { userId: Id }, ack: (res: Ack<DirectConversationPayload>) => void) => void;
  /**
   * Página do histórico em ordem cronológica: sem cursor, as mais recentes;
   * `before`, as anteriores a uma mensagem; `after`, as seguintes.
   */
  'channel:history': (
    req: { channelId: Id; before?: Id; after?: Id; limit?: number },
    ack: (res: Ack<Message[]>) => void,
  ) => void;
  /** A mensagem com as vizinhas, onde quer que esteja no histórico. */
  'message:context': (req: { messageId: Id }, ack: (res: Ack<MessageContext>) => void) => void;
  'message:search': (req: SearchRequest, ack: (res: Ack<SearchResult>) => void) => void;
  /** `attachmentIds`: anexos enviados antes por POST /uploads, na ordem em que aparecem. */
  'message:send': (
    req: { channelId: Id; content: string; attachmentIds?: Id[]; replyToId?: Id },
    ack: (res: Ack<Message>) => void,
  ) => void;
  /** Fixa a mensagem (ou desafixa, com `pinned: false`). Vale para quem pode escrever no canal ou na conversa. */
  'message:pin': (req: { messageId: Id; pinned: boolean }, ack: (res: Ack<null>) => void) => void;
  /** As mensagens fixadas do canal ou da conversa, da mais recente fixação para a mais antiga. */
  'pins:list': (req: { channelId: Id }, ack: (res: Ack<Message[]>) => void) => void;
  /** Os sons do quadro de som do espaço. Quem acrescenta usa POST /sounds (ver server/src/sounds.ts). */
  'sounds:list': (req: { spaceId: Id }, ack: (res: Ack<SoundClip[]>) => void) => void;
  /** Remove um som: quem enviou, ou quem gerencia os canais do espaço. */
  'sound:remove': (req: { id: Id }, ack: (res: Ack<null>) => void) => void;
  /** Cria uma enquete (mensagem com opções para votar). Limites em shared/src/polls.ts. */
  'poll:create': (
    req: { channelId: Id; question: string; options: string[]; multiple?: boolean },
    ack: (res: Ack<Message>) => void,
  ) => void;
  /** Vota na opção, ou tira o voto se já tinha votado nela. Em enquete de uma resposta só, o voto anterior sai. */
  'poll:vote': (req: { messageId: Id; optionId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Encerra a enquete: o autor, ou quem tem MANAGE_MESSAGES no canal. */
  'poll:close': (req: { messageId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Cria uma roleta (mensagem com opções que alguém gira). */
  'roulette:create': (req: { channelId: Id; title?: string; options: string[] }, ack: (res: Ack<Message>) => void) => void;
  /** Gira a roleta: o servidor sorteia a opção, uma vez só, e avisa todo mundo com `roulette:spun`. */
  'roulette:spin': (req: { messageId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Reage à mensagem com um emoji, ou tira a reação se já tinha reagido com ele. */
  'reaction:toggle': (req: { messageId: Id; emoji: string }, ack: (res: Ack<null>) => void) => void;
  /**
   * A pré-visualização do primeiro link de uma mensagem que você pode ler; `null` se a página não tem o que mostrar.
   * O servidor só busca o link que de fato está na mensagem.
   */
  'link:preview': (req: { messageId: Id; url: string }, ack: (res: Ack<LinkPreview | null>) => void) => void;
  /** Só o autor edita; os anexos não mudam. */
  'message:edit': (req: { messageId: Id; content: string }, ack: (res: Ack<Message>) => void) => void;
  /** O autor apaga; em canais, quem tem MANAGE_MESSAGES também. */
  'message:delete': (req: { messageId: Id }, ack: (res: Ack<null>) => void) => void;
  /**
   * Só o administrador geral (SUPER_ADMIN_NAMES): exclui a conta de uma pessoa, com as mensagens, reações e anexos dela. Os
   * espaços que ela era dona passam para quem excluiu. Não vale para si mesmo, para robôs nem para outros administradores gerais.
   */
  'account:delete': (req: { userId: Id }, ack: (res: Ack<null>) => void) => void;
  /**
   * Só o administrador geral: liga (ou muda o prazo de) a máscara de uma conta até `until` (ISO), ou a tira com `null`.
   * Responde com as máscaras em vigor. Ver shared/src/mask.ts.
   */
  'account:mask': (req: { userId: Id; until: string | null }, ack: (res: Ack<AccountMask[]>) => void) => void;
  /**
   * Troca o apelido: o nome que todo mundo vê no lugar do nome da conta, que continua sendo o de entrar. Vazio (ou o
   * próprio nome da conta, igualzinho) tira o apelido. Não vale o nome de outra conta nem o apelido de outra pessoa.
   * Responde com o nome que ficou à mostra.
   */
  'account:rename': (req: { name: string }, ack: (res: Ack<{ displayName: string }>) => void) => void;
  /** Troca o recado embaixo do próprio nome; vazio tira. Responde com o que ficou. */
  'account:note': (req: { note: string }, ack: (res: Ack<{ note: string | null }>) => void) => void;
  /**
   * Troca o PIN da própria conta, conferindo o de agora. Quem errou o PIN de agora entra na mesma contagem de erros do
   * login. Ao trocar, as outras sessões da conta (outros aparelhos e navegadores) acabam: só esta continua aberta.
   */
  'account:change-pin': (req: { currentPin: string; newPin: string }, ack: (res: Ack<null>) => void) => void;
  /** Sai da conta: acaba a sessão desta janela (e de todas as abas do mesmo navegador, que dividem o token). */
  'account:logout': (ack: (res: Ack<null>) => void) => void;
  'typing:start': (req: { channelId: Id }) => void;
  /** O usuário viu o canal: zera as menções dele ali. */
  'mentions:ack': (req: { channelId: Id }) => void;
  'presence:set': (status: SelectableStatus) => void;
  /** A pessoa leu este canal ou conversa até agora: zera as mensagens não lidas dele. */
  'read:mark': (req: { channelId: Id }) => void;
  'voice:join': (req: { channelId: Id }, ack: (res: Ack<VoiceJoinResult>) => void) => void;
  'voice:leave': () => void;
  /**
   * Depois de uma queda curta da conexão: volta para a chamada que o servidor guardou (ver `VOICE_GRACE_MS`). A resposta traz quem
   * está na sala agora; sem a chamada (já acabou), recusa e o cliente entra de novo como sempre.
   */
  'voice:resume': (req: { channelId: Id }, ack: (res: Ack<VoiceJoinResult>) => void) => void;
  'voice:state': (req: { muted: boolean; deafened: boolean }) => void;
  /** Liga ou desliga a câmera na sala em que está; ligar exige STREAM. */
  'voice:video': (req: { enabled: boolean }, ack: (res: Ack<null>) => void) => void;
  'voice:signal': (req: { to: Id; signal: SignalPayload }) => void;
  /** Fecha o microfone de outra pessoa da sua chamada (ela abre de novo quando quiser). */
  'voice:mute-other': (req: { userId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Tira outra pessoa da sua chamada (ela pode entrar de novo). */
  'voice:remove-other': (req: { userId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Começa a compartilhar a tela na sala em que está; exige STREAM. `title` é o que está sendo compartilhado. */
  'stream:start': (req: { title: string }, ack: (res: Ack<null>) => void) => void;
  'stream:stop': () => void;
  /** Risca por cima da transmissão de `userId` (que você assiste, ou a sua): vai para quem está com ela aberta. */
  'stream:draw': (req: { userId: Id } & DrawChunk) => void;
  /** Token para entrar na sala do servidor de mídia da chamada; quem tem STREAM pode enviar vídeo, os outros só recebem. */
  'sfu:token': (ack: (res: Ack<SfuAccess>) => void) => void;
  /** Diagnóstico: o servidor só responde, e o site mede a ida e volta. */
  'net:ping': (ack: (res: Ack<null>) => void) => void;
  /** Diagnóstico: os servidores de rede das chamadas (STUN/TURN), sem precisar entrar numa sala de voz. */
  'net:ice': (ack: (res: Ack<Pick<VoiceJoinResult, 'iceServers' | 'iceTransportPolicy'>>) => void) => void;
  /** Quem transmite manda, de tempos em tempos, uma miniatura da tela (JPEG em data URL) para a prévia da lista. */
  'stream:preview': (req: { image: string }) => void;
  /** A miniatura mais recente da transmissão de alguém da sala; `null` se ainda não chegou nenhuma. */
  'stream:preview:get': (req: { userId: Id }, ack: (res: Ack<{ image: string | null }>) => void) => void;
  /** Pede uma música ao bot (link do YouTube/Spotify ou busca); com `next`, ela vai para a frente da fila. A resposta traz o aviso. */
  'music:play': (req: { input: string; next?: boolean }, ack: (res: Ack<{ message: string }>) => void) => void;
  /** Controla o bot de música; só quem está na mesma sala de voz que ele. */
  'music:control': (req: MusicControl, ack: (res: Ack<null>) => void) => void;
  /** Assiste à transmissão de alguém da mesma sala (até `MAX_WATCHED_STREAMS` ao mesmo tempo). */
  'stream:watch':(req: { userId: Id }, ack: (res: Ack<null>) => void) => void;
  /** Para de assistir à transmissão de `userId`; sem ele, a todas. */
  'stream:unwatch': (req?: { userId?: Id }) => void;
}

export interface ServerToClientEvents {
  'session:ready': (payload: {
    user: User;
    spaces: Space[];
    directs: DirectConversation[];
    /** Quem está do outro lado das conversas diretas. */
    directUsers: User[];
    /** Menções ainda não vistas, por canal (de todos os espaços). */
    mentions: MentionCount[];
    /** Mensagens não lidas por canal e conversa (de todos os espaços); o que não está na lista tem zero. */
    unread: UnreadCount[];
    /** O nome da conta, o de entrar (o `user.displayName` é o apelido, quando há). */
    accountName: string;
    /** É administrador geral (pode excluir contas). */
    superAdmin: boolean;
    /** As máscaras de conta em vigor; vazia para quem não é administrador geral. */
    masks: AccountMask[];
  }) => void;
  /** As máscaras em vigor mudaram; só chega ao administrador geral. */
  'account:masks': (payload: { masks: AccountMask[] }) => void;
  /** O servidor pede que a página recarregue (a chamada em andamento volta sozinha). */
  'session:reload': () => void;
  /** A sessão desta janela acabou (a pessoa saiu da conta, ou trocou o PIN em outro lugar): é preciso entrar de novo. */
  'session:ended': () => void;
  /** Um espaço novo foi criado; todos os usuários já são membros dele. */
  'space:created': (space: Space) => void;
  'space:updated': (space: Space) => void;
  'space:deleted': (payload: { spaceId: Id }) => void;
  /** Um canal novo apareceu no espaço aberto; só chega para quem pode vê-lo. */
  'channel:created': (payload: ChannelCreatedPayload) => void;
  /** Nome, tópico ou categoria mudaram; só chega para quem pode ver o canal. */
  'channel:updated': (channel: Channel) => void;
  'channel:deleted': (payload: { spaceId: Id; channelId: Id }) => void;
  /** Uma conversa direta foi criada ou recebeu mensagem. Chega antes do `message:new`. */
  'dm:upsert': (payload: DirectConversationPayload) => void;
  'message:new': (message: Message) => void;
  'message:updated': (message: Message) => void;
  /** Chegou uma mensagem de outra pessoa num lugar que você lê: mais uma não lida (ou lida, se você está olhando). */
  'unread:bump': (payload: { channelId: Id; spaceId: Id | null }) => void;
  /** As reações de uma mensagem mudaram (a lista inteira, já atualizada). */
  'message:reactions': (payload: { channelId: Id; messageId: Id; reactions: Reaction[] }) => void;
  /** Os sons do espaço mudaram (a lista inteira, já atualizada). */
  'sounds:updated': (payload: { spaceId: Id; clips: SoundClip[] }) => void;
  /** Uma mensagem foi fixada ou desafixada (`pinnedAt` nulo = desafixada). */
  'message:pinned': (payload: { channelId: Id; messageId: Id; pinnedAt: string | null; pinnedById: Id | null }) => void;
  /** Os votos (ou o encerramento) de uma enquete mudaram (a enquete inteira, já atualizada). */
  'poll:updated': (payload: { channelId: Id; messageId: Id; poll: Poll }) => void;
  /** Alguém girou a roleta e a opção sorteada já está decidida; todo mundo anima até ela. */
  'roulette:spun': (payload: { channelId: Id; messageId: Id; roulette: Roulette }) => void;
  'message:deleted': (payload: { channelId: Id; messageId: Id }) => void;
  typing: (payload: { channelId: Id; userId: Id }) => void;
  /** O número de menções não vistas do usuário num canal mudou (0 = todas vistas). */
  'mentions:update': (payload: MentionCount) => void;
  'presence:update': (payload: { userId: Id; status: PresenceStatus }) => void;
  /** Alguém trocou ou tirou a foto de perfil (`avatarId` nulo = sem foto). */
  'user:updated': (payload: { userId: Id; avatarId: Id | null }) => void;
  /** Alguém trocou o apelido (ou o tirou, e voltou o nome da conta): é o nome que passa a aparecer. */
  'user:renamed': (payload: { userId: Id; displayName: string }) => void;
  /** Alguém trocou ou tirou (nulo) o recado. */
  'user:noted': (payload: { userId: Id; note: string | null }) => void;
  'member:joined': (payload: { member: Member; user: User }) => void;
  /** Alguém riscou por cima da transmissão de `userId`. */
  'stream:drawing': (payload: { userId: Id; from: Id } & DrawChunk) => void;
  /** A etiqueta de um membro mudou. */
  'member:updated': (payload: { member: Member }) => void;
  /** Uma conta foi excluída por um administrador geral: some das listas, junto com as mensagens dela. */
  'account:deleted': (payload: { userId: Id }) => void;
  'voice:update': (payload: { channelId: Id; participants: VoiceParticipant[] }) => void;
  'voice:peer-left': (payload: { userId: Id }) => void;
  'voice:signal': (payload: { from: Id; signal: SignalPayload }) => void;
  'voice:ended': (payload: { reason: string }) => void;
  /** Alguém da chamada pediu para o seu microfone fechar: quem fecha é o próprio aparelho. */
  'voice:force-mute': (payload: { reason: string }) => void;
  /** O estado do bot de música na sala em que você está; `null` quando ele saiu da chamada. */
  'music:state': (state: MusicState | null) => void;
}

/** Resposta de `POST /avatar` (nova foto de perfil, corpo = a imagem) e de `DELETE /avatar` (tirar). */
export type AvatarResponse = { ok: true; avatarId: Id | null } | { ok: false; error: string };

export interface SocketData {
  userId: Id;
}
