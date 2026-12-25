import { microphoneConstraints, type VoicePrefs } from '../settings';
import noiseSuppressorUrl from '../noise-suppressor.worklet.js?worker&url';
import { dbToLinear, linearToDb } from './decibels';

/** O que o microfone está captando agora, para o medidor da sensibilidade. */
export interface MicLevel {
  /** Nível em dB, antes da porta (o que decide se ela abre). */
  db: number;
  /** A porta está aberta: sua voz está sendo enviada. */
  open: boolean;
}

/** Em quanto tempo abaixa um som cortado no meio. */
const CLIP_FADE_S = 0.5;
const GATE_WORKLET_URL = `${import.meta.env.BASE_URL}mic-gate.worklet.js`;

/**
 * Microfone → ganho → (cancelamento de ruído com IA) → porta de ruído → saída fixa. Trocar de microfone só troca a
 * fonte: a faixa enviada às conexões continua a mesma, sem renegociar no meio da chamada.
 * A porta (sensibilidade de entrada) roda na thread de áudio, então continua firme
 * com a janela em segundo plano.
 */
export class MicPipeline {
  /** O RNNoise só trabalha a 48 kHz; o Chrome converte de/para a placa de som. */
  private readonly context = new AudioContext({ sampleRate: 48000 });
  private readonly gain = this.context.createGain();
  private readonly output = this.context.createMediaStreamDestination();
  private gate: AudioWorkletNode | null = null;
  private suppressor: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private raw: MediaStream | null = null;
  /** O que vai para as conexões e para o medidor de fala. */
  readonly stream = this.output.stream;

  private constructor(prefs: VoicePrefs) {
    this.gain.gain.value = prefs.inputVolume;
    void this.context.resume();
  }

  /** Prepara a cadeia de áudio; sem suporte a worklet (ou se ele falhar), o microfone fica sempre aberto. */
  static async create(prefs: VoicePrefs, onLevel?: (level: MicLevel) => void): Promise<MicPipeline> {
    const pipeline = new MicPipeline(prefs);
    try {
      await pipeline.context.audioWorklet.addModule(GATE_WORKLET_URL);
      const gate = new AudioWorkletNode(pipeline.context, 'mic-gate', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { report: Boolean(onLevel) },
      });
      gate.port.onmessage = (event: MessageEvent<{ level: number; open: boolean }>) =>
        onLevel?.({ db: linearToDb(event.data.level), open: event.data.open });
      gate.connect(pipeline.output);
      pipeline.gate = gate;
      pipeline.setSensitivity(prefs);
    } catch (err) {
      console.warn('[voz] sem porta de ruído; microfone sempre aberto', err);
    }
    await pipeline.setAiNoiseSuppression(prefs.aiNoiseSuppression);
    return pipeline;
  }

  /** Para onde o ganho manda o som: a porta de ruído, ou direto à saída se ela não carregou. */
  private get tail(): AudioNode {
    return this.gate ?? this.output;
  }

  /** Liga ou desliga o cancelamento de ruído com IA; se não carregar, o microfone segue sem ele. */
  async setAiNoiseSuppression(enabled: boolean): Promise<void> {
    if (enabled && !this.suppressor) {
      try {
        await this.context.audioWorklet.addModule(noiseSuppressorUrl);
        this.suppressor = new AudioWorkletNode(this.context, 'noise-suppressor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
      } catch (err) {
        console.warn('[voz] sem cancelamento de ruído com IA', err);
        enabled = false;
      }
    }
    this.gain.disconnect();
    this.suppressor?.disconnect();
    if (enabled && this.suppressor) {
      this.gain.connect(this.suppressor).connect(this.tail);
    } else {
      this.gain.connect(this.tail);
    }
  }

  use(raw: MediaStream): void {
    this.source?.disconnect();
    this.raw?.getTracks().forEach((track) => track.stop());
    this.raw = raw;
    this.source = this.context.createMediaStreamSource(raw);
    this.source.connect(this.gain);
  }

  /** Solta o microfone aberto; a cadeia continua de pé, em silêncio, até o próximo `use`. */
  release(): void {
    this.raw?.getTracks().forEach((track) => track.stop());
  }

  /** `smoothing` (s): quanto menor, mais rápido o volume muda. */
  setVolume(volume: number, smoothing = 0.05): void {
    this.gain.gain.setTargetAtTime(volume, this.context.currentTime, smoothing);
  }

  /** Decodifica um áudio (MP3, OGG, WAV...) para tocar aqui. */
  decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
    return this.context.decodeAudioData(bytes);
  }

  /**
   * Toca o som junto com o microfone: ele entra na mesma saída que vai para a chamada, então todo mundo o ouve como se
   * viesse de você. Com `monitor`, você também o ouve (no volume `monitor`, de 0 a 1). Devolve a função que o corta.
   * `onEnded` roda quando termina ou é cortado. Com `maxSeconds`, um som mais longo abaixa e para ali.
   */
  playClip(buffer: AudioBuffer, volume: number, monitor: number, onEnded: () => void, maxSeconds = Infinity): () => void {
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    const toCall = this.context.createGain();
    toCall.gain.value = volume;
    source.connect(toCall).connect(this.output);
    let toYou: GainNode | null = null;
    if (monitor > 0) {
      toYou = this.context.createGain();
      toYou.gain.value = volume * monitor;
      source.connect(toYou).connect(this.context.destination);
    }
    source.onended = () => {
      source.disconnect();
      toCall.disconnect();
      toYou?.disconnect();
      onEnded();
    };
    if (buffer.duration > maxSeconds) {
      const end = this.context.currentTime + maxSeconds;
      for (const node of [toCall, toYou]) {
        node?.gain.setValueAtTime(node.gain.value, end - CLIP_FADE_S);
        node?.gain.linearRampToValueAtTime(0, end);
      }
      source.start(0, 0, maxSeconds);
    } else {
      source.start();
    }
    return () => {
      try {
        source.stop();
      } catch {
        // já terminou
      }
    };
  }

  /** Por qual saída de áudio você ouve o som que toca (onde o navegador permite; padrão: a do sistema). */
  setMonitorDevice(deviceId: string | null): void {
    const context = this.context as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    void context.setSinkId?.(deviceId ?? '').catch(() => {});
  }

  /** Automático = sempre aberto; manual = só passa o que está acima do limite. */
  setSensitivity({ autoSensitivity, inputSensitivity }: Pick<VoicePrefs, 'autoSensitivity' | 'inputSensitivity'>): void {
    this.gate?.port.postMessage({ enabled: !autoSensitivity, threshold: dbToLinear(inputSensitivity) });
  }

  close(): void {
    this.source?.disconnect();
    this.suppressor?.port.postMessage('close');
    this.raw?.getTracks().forEach((track) => track.stop());
    this.stream.getTracks().forEach((track) => track.stop());
    void this.context.close();
  }
}

/** Abre o microfone escolhido; se ele não existir mais (desconectado), usa o padrão do sistema. */
export async function openMicrophone(prefs: VoicePrefs): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(prefs), video: false });
  } catch (err) {
    const missing = err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
    if (!prefs.inputDeviceId || !missing) throw err;
    return navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints({ ...prefs, inputDeviceId: null }), video: false });
  }
}

/** Mudou algo que só vale abrindo o microfone de novo? */
export const micChanged = (a: VoicePrefs, b: VoicePrefs) =>
  a.inputDeviceId !== b.inputDeviceId ||
  a.echoCancellation !== b.echoCancellation ||
  a.noiseSuppression !== b.noiseSuppression ||
  a.aiNoiseSuppression !== b.aiNoiseSuppression;
