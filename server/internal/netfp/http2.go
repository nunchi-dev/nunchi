package netfp

import (
	"strconv"
	"strings"
)

// computeAkamai builds the Akamai HTTP/2 fingerprint S|WU|P|PS as tls.peet.ws reports it:
//
//   - S: the first non-ACK SETTINGS frame, id:value pairs in wire order joined by ";"
//   - WU: the increment of the first WINDOW_UPDATE frame, "00" when there is none
//   - P: every PRIORITY frame as stream:exclusive:dependency:weight (weight = wire value + 1),
//     joined by ",", "0" when there are none
//   - PS: the first letter after ":" of each pseudo-header of the first request, joined by ","
//     ("?" for a byte that is not printable ASCII, so the value is text whatever a client sends)
func computeAkamai(in *Inputs) Result {
	p := in.HTTP2
	if p == nil {
		return missing(SignalHTTP2Frames)
	}
	var settings []string
	if sf := p.FirstSettings(); sf != nil {
		for _, s := range sf.Settings {
			settings = append(settings, strconv.FormatUint(uint64(s.ID), 10)+":"+strconv.FormatUint(uint64(s.Value), 10))
		}
	}
	wu := "00"
	if len(p.WindowUpdates) > 0 {
		wu = strconv.FormatUint(uint64(p.WindowUpdates[0].Increment), 10)
	}
	prio := "0"
	if len(p.Priorities) > 0 {
		parts := make([]string, len(p.Priorities))
		for i, pr := range p.Priorities {
			excl := "0"
			if pr.Exclusive {
				excl = "1"
			}
			parts[i] = strconv.FormatUint(uint64(pr.StreamID), 10) + ":" + excl + ":" +
				strconv.FormatUint(uint64(pr.DependsOn), 10) + ":" + strconv.Itoa(int(pr.Weight)+1)
		}
		prio = strings.Join(parts, ",")
	}
	var pseudo []string
	complete := false
	if p.Headers != nil {
		complete = p.Headers.Complete
		for _, name := range p.Headers.PseudoHeaderOrder {
			if len(name) > 1 {
				pseudo = append(pseudo, pseudoLetter(name))
			}
		}
	}
	fp := strings.Join(settings, ";") + "|" + wu + "|" + prio + "|" + strings.Join(pseudo, ",")
	return value(fp, map[string]any{
		"hash":              md5Hex(fp),
		"headersComplete":   complete,
		"settings":          strings.Join(settings, ";"),
		"windowUpdate":      wu,
		"priority":          prio,
		"pseudoHeaderOrder": strings.Join(pseudo, ","),
		"headersPriority":   headersPriority(in),
	})
}

// headersPriority prints the priority carried in the first HEADERS frame in the same form as P
// (it is not part of the Akamai string, but tells Chrome-style clients apart).
func headersPriority(in *Inputs) string {
	if in.HTTP2.Headers == nil || in.HTTP2.Headers.Priority == nil {
		return ""
	}
	pr := in.HTTP2.Headers.Priority
	excl := "0"
	if pr.Exclusive {
		excl = "1"
	}
	return strconv.FormatUint(uint64(pr.StreamID), 10) + ":" + excl + ":" +
		strconv.FormatUint(uint64(pr.DependsOn), 10) + ":" + strconv.Itoa(int(pr.Weight)+1)
}

// pseudoLetter is the letter that stands for a pseudo-header in the Akamai fingerprint: the byte
// after ":" when it is printable ASCII, else "?". HPACK names can hold any byte, and one byte of a
// multi-byte character is not text: it would make the fingerprint, and the bundle, invalid UTF-8.
func pseudoLetter(name string) string {
	if c := name[1]; c > ' ' && c < 0x7f {
		return name[1:2]
	}
	return "?"
}
