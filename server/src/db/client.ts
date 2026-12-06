import { PrismaPg } from '@prisma/adapter-pg';
import { createHash } from 'node:crypto';
import { PrismaClient } from '../generated/prisma/client.js';

export type Db = PrismaClient;

export function createDb(url = process.env.DATABASE_URL): Db {
  if (!url) {
    throw new Error('DATABASE_URL não definida. Copie server/.env.example para server/.env e ajuste a conexão.');
  }
  const adapter = new PrismaPg(
    {
      connectionString: url,
      max: 10,
      // Uma conexão parada fecha depois de um tempo; quem pede uma e não consegue (o banco está fora do ar, ou as 10 estão ocupadas)
      // recebe um erro em 10 s em vez de esperar para sempre.
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    },
    // O banco derrubando uma conexão parada não pode passar em silêncio; a conexão é reaberta no próximo pedido.
    { onPoolError: (err) => console.error('[banco] erro numa conexão parada', err.message) },
  );
  return new PrismaClient({ adapter });
}

/** O banco guarda só o hash do token de sessão, nunca o token. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
