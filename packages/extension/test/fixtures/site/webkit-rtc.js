// Test fixture: a peer connection made through the legacy webkitRTCPeerConnection name when the
// browser has it, with servers changed later by setConfiguration.
(() => {
  const legacy = window.webkitRTCPeerConnection;
  const result = { alias: legacy === undefined ? null : legacy === window.RTCPeerConnection };
  const Ctor = legacy || window.RTCPeerConnection;
  const pc = new Ctor({ iceServers: [{ urls: 'stun:192.168.0.1:3478' }] });
  result.constructorKept = pc.constructor === Ctor;
  try {
    pc.setConfiguration({ iceServers: [{ urls: 'stun:10.0.0.1:3478' }] });
    result.setConfiguration = true;
  } catch (error) {
    result.setConfiguration = String(error);
  }
  pc.createDataChannel('probe');
  pc.createOffer()
    .then((offer) => pc.setLocalDescription(offer))
    .catch(() => {});
  window.__webkitRtc = result;
})();
