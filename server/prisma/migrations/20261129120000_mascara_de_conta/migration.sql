-- Máscara de conta: por um tempo, a conta vê o Coreto parado. Só acrescenta colunas vazias.

-- AlterTable
ALTER TABLE "User" ADD COLUMN "maskedSince" TIMESTAMP(3),
ADD COLUMN "maskedUntil" TIMESTAMP(3);
