-- Apelido: o nome que aparece para os outros no lugar do nome da conta (que continua sendo o de entrar). Só uma coluna nova,
-- vazia: quem não tem apelido continua aparecendo pelo nome da conta.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "nickname" VARCHAR(32);
