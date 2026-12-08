export function describeMediaError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Permissão do microfone negada pelo navegador.';
    if (err.name === 'NotFoundError') return 'Nenhum microfone encontrado.';
    if (err.name === 'NotReadableError') return 'O microfone está em uso por outro programa.';
  }
  return err instanceof Error ? err.message : 'Não foi possível entrar na chamada.';
}

export function describeCameraError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Permissão da câmera negada pelo navegador.';
    if (err.name === 'NotFoundError') return 'Nenhuma câmera encontrada.';
    if (err.name === 'NotReadableError') return 'A câmera está em uso por outro programa.';
  }
  return err instanceof Error ? err.message : 'Não foi possível ligar a câmera.';
}

/** Mensagem para falhas do seletor de tela; `null` quando a pessoa só cancelou. */
export function describeScreenError(err: unknown): string | null {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') return null;
    if (err.name === 'NotReadableError') return 'O navegador não conseguiu capturar essa tela.';
    if (err.name === 'NotSupportedError') return 'Este navegador não compartilha a tela.';
  }
  return err instanceof Error ? err.message : 'Não foi possível compartilhar a tela.';
}
