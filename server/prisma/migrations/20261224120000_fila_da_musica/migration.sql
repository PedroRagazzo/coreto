-- O que o bot de música estava tocando e a fila, para retomar depois de um reinício do servidor. Só uma tabela nova, com no
-- máximo uma linha.

-- CreateTable
CREATE TABLE "MusicSnapshot" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "data" JSONB NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MusicSnapshot_pkey" PRIMARY KEY ("id")
);
