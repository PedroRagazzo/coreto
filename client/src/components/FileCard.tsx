import { fileKind, formatBytes } from '@shared/files';
import { playableKind } from '@shared/media';
import type { Attachment } from '@shared/models';
import { ATTACHMENT_RETENTION_DAYS } from '@shared/protocol';
import { Download, FileX, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { attachmentUrl } from '../lib/uploads';
import { FileIcon } from './FileIcon';

/** Os arquivos de uma mensagem (os que não são imagem): um cartão por arquivo, com nome, tamanho e o botão de baixar. */
export function FileList({ files }: { files: Attachment[] }) {
  return (
    <ul aria-label="Arquivos" className="mt-1 flex flex-col gap-1.5">
      {files.map((file) => (
        <FileCard key={file.id} file={file} />
      ))}
    </ul>
  );
}

/** Os anexos que o servidor já apagou (passaram do prazo): um aviso por anexo, no lugar da imagem ou do arquivo. */
export function ExpiredList({ files }: { files: Attachment[] }) {
  return (
    <ul aria-label="Arquivos apagados" className="mt-1 flex flex-col gap-1.5">
      {files.map((file) => (
        <li
          key={file.id}
          className="flex w-full max-w-sm items-center gap-3 rounded-lg border border-dashed border-line p-3 text-faint"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-elevated/60">
            <FileX size={20} aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm line-through decoration-faint/60">{file.fileName}</span>
            <span className="block text-xs">
              {formatBytes(file.size)} · apagado depois de {ATTACHMENT_RETENTION_DAYS} dias para liberar espaço
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Os vídeos e áudios da mensagem: tocam aqui mesmo, sem baixar. O formato é um palpite pela extensão do nome (o servidor só
 * entrega como mídia o que confere pelo conteúdo): se o arquivo não tocar, o cartão de baixar toma o lugar.
 */
export function MediaList({ files }: { files: Attachment[] }) {
  return (
    <ul aria-label="Vídeos e áudios" className="mt-1 flex flex-col gap-2">
      {files.map((file) => (
        <MediaCard key={file.id} file={file} />
      ))}
    </ul>
  );
}

function MediaCard({ file }: { file: Attachment }) {
  const kind = playableKind(file.fileName);
  const [failed, setFailed] = useState(false);
  if (!kind || failed) return <FileCard file={file} />;
  const url = attachmentUrl(file);
  return (
    <li className="w-full max-w-md">
      {kind === 'video' ? (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          aria-label={file.fileName}
          onError={() => setFailed(true)}
          className="max-h-80 w-full rounded-lg bg-black"
        />
      ) : (
        <audio src={url} controls preload="none" aria-label={file.fileName} onError={() => setFailed(true)} className="w-full" />
      )}
      <div className="mt-1 flex items-center gap-2 text-xs text-faint">
        <span className="min-w-0 truncate">{file.fileName}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0">{formatBytes(file.size)}</span>
        <a href={url} download={file.fileName} className="ml-auto flex shrink-0 items-center gap-1 text-link hover:underline">
          <Download size={13} aria-hidden /> Baixar
        </a>
      </div>
    </li>
  );
}

function FileCard({ file }: { file: Attachment }) {
  const program = fileKind(file.fileName) === 'program';
  return (
    <li className="w-full max-w-sm">
      {/* O servidor responde com "attachment": o navegador baixa em vez de abrir. */}
      <a
        href={attachmentUrl(file)}
        download={file.fileName}
        title={program ? `${file.fileName}: é um programa. Só abra se confiar em quem enviou.` : `Baixar ${file.fileName}`}
        className="group flex items-center gap-3 rounded-lg border border-line bg-rail/60 p-3 hover:border-accent/60 hover:bg-hover/60 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-elevated text-muted">
          <FileIcon name={file.fileName} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-link group-hover:underline">{file.fileName}</span>
          <span className="flex items-center gap-1 text-xs text-faint">
            {formatBytes(file.size)}
            {program && (
              <>
                <span aria-hidden>·</span>
                <ShieldAlert size={12} className="text-idle" aria-hidden />
                <span className="text-idle">programa: só abra se confiar</span>
              </>
            )}
          </span>
        </span>
        <Download size={18} className="shrink-0 text-muted group-hover:text-fg" aria-label="Baixar" />
      </a>
    </li>
  );
}
