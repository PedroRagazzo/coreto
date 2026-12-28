import type { Id } from '@shared/models';
import { StrokeBoard } from '@shared/stream-drawing';

const boards = new Map<Id, StrokeBoard>();

/** Os traços por cima da transmissão de alguém. Fora do estado global: mudam várias vezes por segundo e só o palco os lê. */
export function drawingsOn(streamerId: Id): StrokeBoard {
  let board = boards.get(streamerId);
  if (!board) boards.set(streamerId, (board = new StrokeBoard()));
  return board;
}
