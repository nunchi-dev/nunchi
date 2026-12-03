package tlscap

// MaxWire is the bound on Capture.Wire for a message body of at most maxLen bytes: what the
// message takes as one-byte records (6 bytes per message byte), 16 warning alerts, and one
// record of the largest size. Wire stays within it because it keeps the records that carry the
// message, the warning alerts since the last of them and the record being read.
func MaxWire(maxLen int) int {
	maxLen = min(maxLen, 1<<24-1) // a handshake body has a 24-bit length: no larger limit applies
	return (recordHeaderLen+1)*(handshakeHeaderLen+maxLen) +
		maxUselessRecords*(recordHeaderLen+alertRecordLen) +
		recordHeaderLen + maxRecordPayload
}
