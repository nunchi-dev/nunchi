package match

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"
)

// SealID is the domain of the digests in a sealed profile.
const SealID = "match-seal-v1"

// MaxSetMembers is the most members a set of a sealed profile holds; a larger set is left out.
const MaxSetMembers = 512

func sealText(name, text string) string {
	h := sha256.New()
	h.Write([]byte(SealID))
	h.Write([]byte{0})
	h.Write([]byte(name))
	h.Write([]byte{0})
	h.Write([]byte(text))
	return hex.EncodeToString(h.Sum(nil)[:16])
}

// Seal returns the profile as a re-visit test keeps it, for match-v0: what V0 compares only for
// equality becomes a digest of the attribute name and the value (a list or a number as a text,
// each member of a set on its own), so that two sealed profiles compare as the raw ones do. Three
// values stay readable, because V0 compares more than their equality: availWidth (a distance), the
// noise verdict of the canvas, and the major version of the browser, which stays in front of the
// digest of the whole version ("143.<digest>"). Left out are the volatile attributes, which are
// never scored, the platform, which only flags the profile that holds it, the attributes V0 does
// not know, and a set of more than MaxSetMembers members.
func (p Profile) Seal() Profile {
	if p.Sealed {
		return p
	}
	out := Profile{StoredID: p.StoredID, ObservedAt: p.ObservedAt, PrivateMode: p.PrivateMode, Sealed: true}
	for name, v := range p.Attrs {
		a, known := V0.byName[name]
		switch {
		case name == "ipPrefix" || name == "ja4":
			// Blocking keys outside the scored attributes.
			out.set(name, sealValue(name, v))
		case !known || a.Role == volatile:
			continue
		case !comparable(a.Kind, v):
			continue // V0 never compares it, and a digest could make it comparable
		case a.Kind == numeric:
			out.set(name, v)
		case a.Kind == version:
			head := ""
			if n := major(v.Text); n >= 0 {
				head = strconv.Itoa(n)
			}
			out.set(name, TextValue(head+"."+sealText(name, "s:"+v.Text)))
		default:
			out.set(name, sealValue(name, v))
		}
	}
	if v := p.get("canvasNoise"); v.Kind != Missing {
		out.set("canvasNoise", v) // a verdict, read by its value
	}
	return out
}

// sealValue digests a value with its kind, so that values of two kinds stay unequal.
func sealValue(name string, v Value) Value {
	switch v.Kind {
	case Text:
		return TextValue(sealText(name, "s:"+v.Text))
	case List:
		return TextValue(sealText(name, "l:"+v.Text))
	case Number:
		return TextValue(sealText(name, "n:"+strconv.FormatFloat(v.Number, 'g', -1, 64)))
	case Set:
		if len(v.Items) > MaxSetMembers {
			return Value{}
		}
		items := make([]string, len(v.Items))
		for i, item := range v.Items {
			items[i] = sealText(name, item)
		}
		return SetValue(items)
	}
	return Value{}
}
