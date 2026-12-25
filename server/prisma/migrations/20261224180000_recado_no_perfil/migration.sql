-- Recado: uma frase curta que aparece embaixo do nome da pessoa. Só uma coluna nova, vazia.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "note" VARCHAR(60);
