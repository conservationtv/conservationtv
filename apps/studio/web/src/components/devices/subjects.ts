export function deviceSubjectId(deviceId: string): string {
  return `device:${deviceId}`;
}

export function exposureSubjectId(exposureId: string): string {
  return `exposure:${exposureId}`;
}

export function programSubjectId(outputId: string): string {
  return `program:${outputId}`;
}

export function forwardSubjectId(forwardId: string): string {
  return `forward:${forwardId}`;
}

export function previewSubjectId(previewId: string): string {
  return `preview:${previewId}`;
}

export function channelSubjectId(channelId: string): string {
  return `channel:${channelId}`;
}

export function recorderSubjectId(recorderId: string): string {
  return `recorder:${recorderId}`;
}
