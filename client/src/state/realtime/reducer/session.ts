// Conexão, sessão, espaços, canais, conversas diretas, navegação, presença, menções e não lidas.

import type { AccountMask } from '@shared/mask';
import type { Id, MentionCount, Message, UnreadCount, VoiceParticipant } from '@shared/models';
import { deletedReply } from '@shared/reply';
import type { RealtimeState } from '../state';
import type { ActionOf } from '../types';
import { closeStage, withoutKey } from './helpers';

export function connection(state: RealtimeState, action: ActionOf<'connection'>): RealtimeState {
  return { ...state, connection: action.connection, connectionError: action.error ?? null };
}

export function session(state: RealtimeState, action: ActionOf<'session'>): RealtimeState {
  const users = { ...state.users, [action.user.id]: action.user };
  for (const user of action.directUsers) users[user.id] = user;
  // Mantém conversas abertas localmente que ainda não têm mensagens (o servidor só lista as com mensagens).
  const directs = { ...state.directs };
  for (const conversation of action.directs) directs[conversation.id] = conversation;
  const mentions: Record<Id, MentionCount> = {};
  for (const mention of action.mentions) mentions[mention.channelId] = mention;
  const unread: Record<Id, UnreadCount> = {};
  for (const entry of action.unread) unread[entry.channelId] = entry;
  return {
    ...state,
    unread,
    connection: 'ready',
    connectionError: null,
    me: action.user,
    accountName: action.accountName,
    superAdmin: action.superAdmin,
    masks: masksById(action.masks),
    spaces: action.spaces,
    users,
    directs,
    mentions,
  };
}

/** `?? []`: um servidor de antes da máscara não manda a lista. */
const masksById = (masks: AccountMask[] | undefined): Record<Id, AccountMask> =>
  Object.fromEntries((masks ?? []).map((mask) => [mask.userId, mask]));

export function accountMasks(state: RealtimeState, action: ActionOf<'account:masks'>): RealtimeState {
  return { ...state, masks: masksById(action.masks) };
}

/** Uma conta foi excluída: some das listas, junto com as mensagens dela e as conversas diretas com ela. */
export function accountDeleted(state: RealtimeState, action: ActionOf<'account:deleted'>): RealtimeState {
  const { userId } = action;
  const removed = new Set<Id>();
  const messages: Record<Id, Message[]> = {};
  for (const [channelId, list] of Object.entries(state.messages)) {
    messages[channelId] = list.filter((m) => {
      if (m.authorId !== userId) return true;
      removed.add(m.id);
      return false;
    });
  }
  // As respostas às mensagens que sumiram continuam, mostrando que a original sumiu.
  for (const [channelId, list] of Object.entries(messages)) {
    messages[channelId] = list.map((m) => (m.replyTo && removed.has(m.replyTo.id) ? { ...m, replyTo: deletedReply(m.replyTo.id) } : m));
  }
  const goneDirects = Object.values(state.directs).filter((c) => c.participantIds.includes(userId)).map((c) => c.id);
  const directs = { ...state.directs };
  const unread = { ...state.unread };
  for (const id of goneDirects) {
    delete directs[id];
    delete messages[id];
    delete unread[id];
  }
  const snapshot = state.snapshot
    ? {
        ...state.snapshot,
        members: state.snapshot.members.filter((m) => m.userId !== userId),
        users: state.snapshot.users.filter((u) => u.id !== userId),
        voice: state.snapshot.voice.filter((p) => p.userId !== userId),
      }
    : null;
  return {
    ...state,
    ...closeStage(state, userId),
    users: withoutKey(state.users, userId),
    snapshot,
    directs,
    unread,
    messages,
    activeDirectId: state.activeDirectId && goneDirects.includes(state.activeDirectId) ? null : state.activeDirectId,
    replyingTo: state.replyingTo && (removed.has(state.replyingTo.id) || state.replyingTo.authorId === userId) ? null : state.replyingTo,
    voice: Object.fromEntries(Object.entries(state.voice).map(([channelId, list]) => [channelId, list.filter((p) => p.userId !== userId)])),
  };
}

export function spaceCreated(state: RealtimeState, action: ActionOf<'space:created'>): RealtimeState {
  if (state.spaces.some((s) => s.id === action.space.id)) return state;
  return { ...state, spaces: [...state.spaces, action.space] };
}

export function spaceUpdated(state: RealtimeState, action: ActionOf<'space:updated'>): RealtimeState {
  return {
    ...state,
    spaces: state.spaces.map((s) => (s.id === action.space.id ? action.space : s)),
    snapshot: state.snapshot?.space.id === action.space.id ? { ...state.snapshot, space: action.space } : state.snapshot,
  };
}

export function spaceDeleted(state: RealtimeState, action: ActionOf<'space:deleted'>): RealtimeState {
  const wasOpen = state.snapshot?.space.id === action.spaceId;
  return {
    ...state,
    spaces: state.spaces.filter((s) => s.id !== action.spaceId),
    activeChannelBySpace: withoutKey(state.activeChannelBySpace, action.spaceId),
    snapshot: wasOpen ? null : state.snapshot,
    voice: wasOpen ? {} : state.voice,
    mentions: Object.fromEntries(Object.entries(state.mentions).filter(([, m]) => m.spaceId !== action.spaceId)),
  };
}

export function channelCreated(state: RealtimeState, action: ActionOf<'channel:created'>): RealtimeState {
  const { channel, permissions } = action.payload;
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.space.id !== channel.spaceId) return state;
  if (snapshot.channels.some((c) => c.id === channel.id)) return state;
  return {
    ...state,
    snapshot: {
      ...snapshot,
      channels: [...snapshot.channels, channel].sort((a, b) => a.position - b.position),
      permissions: { ...snapshot.permissions, [channel.id]: permissions },
    },
  };
}

export function channelUpdated(state: RealtimeState, action: ActionOf<'channel:updated'>): RealtimeState {
  const snapshot = state.snapshot;
  if (!snapshot || !snapshot.channels.some((c) => c.id === action.channel.id)) return state;
  const channels = snapshot.channels
    .map((c) => (c.id === action.channel.id ? action.channel : c))
    .sort((a, b) => a.position - b.position);
  return { ...state, snapshot: { ...snapshot, channels } };
}

export function channelDeleted(state: RealtimeState, action: ActionOf<'channel:deleted'>): RealtimeState {
  const { spaceId, channelId } = action;
  const snapshot = state.snapshot;
  const activeChannelBySpace =
    state.activeChannelBySpace[spaceId] === channelId
      ? withoutKey(state.activeChannelBySpace, spaceId)
      : state.activeChannelBySpace;
  return {
    ...state,
    activeChannelBySpace,
    snapshot:
      snapshot?.space.id === spaceId
        ? {
            ...snapshot,
            channels: snapshot.channels.filter((c) => c.id !== channelId),
            permissions: withoutKey(snapshot.permissions, channelId),
          }
        : snapshot,
    messages: withoutKey(state.messages, channelId),
    typing: withoutKey(state.typing, channelId),
    voice: withoutKey(state.voice, channelId),
    mentions: withoutKey(state.mentions, channelId),
  };
}

export function dmUpsert(state: RealtimeState, action: ActionOf<'dm:upsert'>): RealtimeState {
  const { conversation, users: participants } = action.payload;
  const users = { ...state.users };
  for (const user of participants) users[user.id] = user;
  return { ...state, users, directs: { ...state.directs, [conversation.id]: conversation } };
}

export function dmSelect(state: RealtimeState, action: ActionOf<'dm:select'>): RealtimeState {
  return {
    ...state,
    replyingTo: null,
    stages: [],
    focusedStage: null,
    callView: false,
    activeSpaceId: null,
    activeDirectId: action.conversationId,
  };
}

export function unreadBump(state: RealtimeState, action: ActionOf<'unread:bump'>): RealtimeState {
  const current = state.unread[action.channelId];
  return {
    ...state,
    unread: {
      ...state.unread,
      [action.channelId]: { channelId: action.channelId, spaceId: action.spaceId, count: (current?.count ?? 0) + 1 },
    },
  };
}

export function unreadClear(state: RealtimeState, action: ActionOf<'unread:clear'>): RealtimeState {
  return state.unread[action.channelId] ? { ...state, unread: withoutKey(state.unread, action.channelId) } : state;
}

export function spaceSelect(state: RealtimeState, action: ActionOf<'space:select'>): RealtimeState {
  return {
    ...state,
    replyingTo: null,
    ...(action.keepView ? {} : { stages: [], focusedStage: null, callView: false }),
    activeSpaceId: action.spaceId,
    snapshot: state.snapshot?.space.id === action.spaceId ? state.snapshot : null,
  };
}

export function spaceSnapshot(state: RealtimeState, action: ActionOf<'space:snapshot'>): RealtimeState {
  if (action.snapshot.space.id !== state.activeSpaceId) return state; // resposta atrasada de outro espaço
  const users = { ...state.users };
  for (const user of action.snapshot.users) users[user.id] = user;
  const voice: Record<Id, VoiceParticipant[]> = {};
  for (const p of action.snapshot.voice) (voice[p.channelId] ??= []).push(p);
  // A chamada em que você está pode ser de outro espaço: o retrato só traz a voz do espaço aberto, e sem a sala dela os sons
  // de saída tocariam e quem assiste a sua tela deixaria de receber (o servidor segue mandando a lista pela sala de voz).
  const mine = state.myVoice.channelId;
  if (mine && !voice[mine] && state.voice[mine]) voice[mine] = state.voice[mine];
  return { ...state, snapshot: action.snapshot, users, voice };
}

export function channelSelect(state: RealtimeState, action: ActionOf<'channel:select'>): RealtimeState {
  return {
    ...state,
    replyingTo: null,
    ...(action.keepView ? {} : { stages: [], focusedStage: null, callView: false }),
    activeChannelBySpace: { ...state.activeChannelBySpace, [action.spaceId]: action.channelId },
  };
}

export function presence(state: RealtimeState, action: ActionOf<'presence'>): RealtimeState {
  const user = state.users[action.userId];
  if (!user) return state;
  const updated = { ...user, status: action.status };
  return {
    ...state,
    users: { ...state.users, [action.userId]: updated },
    me: state.me?.id === action.userId ? updated : state.me,
  };
}

/** Alguém trocou ou tirou a foto de perfil. */
export function userAvatar(state: RealtimeState, action: ActionOf<'user:avatar'>): RealtimeState {
  const user = state.users[action.userId];
  if (!user) return state;
  const updated = { ...user, avatarId: action.avatarId };
  return {
    ...state,
    users: { ...state.users, [action.userId]: updated },
    me: state.me?.id === action.userId ? updated : state.me,
  };
}

/** Alguém trocou o apelido (ou o tirou). */
export function userRenamed(state: RealtimeState, action: ActionOf<'user:renamed'>): RealtimeState {
  const user = state.users[action.userId];
  if (!user) return state;
  const updated = { ...user, displayName: action.displayName };
  return {
    ...state,
    users: { ...state.users, [action.userId]: updated },
    me: state.me?.id === action.userId ? updated : state.me,
  };
}

/** Alguém trocou ou tirou o recado. */
export function userNoted(state: RealtimeState, action: ActionOf<'user:noted'>): RealtimeState {
  const user = state.users[action.userId];
  if (!user) return state;
  const updated = { ...user, note: action.note };
  return {
    ...state,
    users: { ...state.users, [action.userId]: updated },
    me: state.me?.id === action.userId ? updated : state.me,
  };
}

export function memberJoined(state: RealtimeState, action: ActionOf<'member:joined'>): RealtimeState {
  const users = { ...state.users, [action.user.id]: action.user };
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.space.id !== action.member.spaceId) return { ...state, users };
  if (snapshot.members.some((m) => m.userId === action.member.userId)) return { ...state, users };
  return { ...state, users, snapshot: { ...snapshot, members: [...snapshot.members, action.member] } };
}

/** A etiqueta de um membro mudou. */
export function memberUpdated(state: RealtimeState, action: ActionOf<'member:updated'>): RealtimeState {
  const { snapshot } = state;
  const { member } = action;
  if (!snapshot || snapshot.space.id !== member.spaceId) return state;
  return { ...state, snapshot: { ...snapshot, members: snapshot.members.map((m) => (m.userId === member.userId ? member : m)) } };
}

export function mentionsUpdate(state: RealtimeState, action: ActionOf<'mentions:update'>): RealtimeState {
  const { mention } = action;
  return {
    ...state,
    mentions:
      mention.count > 0
        ? { ...state.mentions, [mention.channelId]: mention }
        : withoutKey(state.mentions, mention.channelId),
  };
}
