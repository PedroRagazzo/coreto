// Voz, câmera e tela da chamada. O resto do app importa daqui; os outros arquivos desta pasta são o recheio:
//   manager.ts        a chamada em si: entrar, sair, conexões, sinalização, por onde a tela vai
//   peer.ts           a conexão com uma pessoa e o que sai por ela
//   microphone.ts     o microfone (ganho, cancelamento de ruído, porta de ruído)
//   playback.ts       como a voz de cada pessoa toca (volume, nivelador, saída)
//   speaking.ts       quem está falando
//   soundboard.ts     os sons do quadro de som
//   quality.ts        a qualidade da conexão com cada pessoa
//   camera.ts         a câmera
//   screen.ts         a captura da tela e o tamanho em que ela sai
//   remote-screens.ts qual tela mostrar quando ela chega por dois caminhos
//   stream-stats.ts   os números do painel de estatísticas da transmissão
//   rtc-report.ts     leituras das estatísticas do WebRTC
//   errors.ts         as mensagens de falha de microfone, câmera e tela

export { describeCameraError, describeMediaError, describeScreenError } from './errors';
export { VoiceManager, type VoiceEvents } from './manager';
export { MicPipeline, openMicrophone, type MicLevel } from './microphone';
export { applyOutput } from './playback';
export { supportsH264, type ScreenShareOptions } from './screen';
export type { StreamStats } from './stream-stats';
