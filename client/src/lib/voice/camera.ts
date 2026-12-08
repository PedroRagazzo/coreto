/** Câmera leve para caber na malha: cada pessoa envia uma cópia para cada outra. */
const CAMERA_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 640 },
  height: { ideal: 360 },
  frameRate: { ideal: 24, max: 30 },
};

export const CAMERA_MAX_BITRATE = 600_000;

export async function openCamera(deviceId: string | null): Promise<MediaStream> {
  const constraints = (id: string | null) => ({ ...CAMERA_CONSTRAINTS, ...(id && { deviceId: { exact: id } }) });
  try {
    return await navigator.mediaDevices.getUserMedia({ video: constraints(deviceId), audio: false });
  } catch (err) {
    const missing = err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
    if (!deviceId || !missing) throw err;
    return navigator.mediaDevices.getUserMedia({ video: constraints(null), audio: false });
  }
}
