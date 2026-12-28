// Off-main-thread PCM capture AudioWorklet for reliable low-latency recording on mobile & desktop

class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const channelData = input[0];
      if (channelData && channelData.length > 0) {
        // Copy buffer before transferring so we never reuse detached memory
        const copy = new Float32Array(channelData.length);
        copy.set(channelData);
        this.port.postMessage(copy, [copy.buffer]);
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
