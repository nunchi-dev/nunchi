package match

import (
	"regexp"
	"strings"
)

// The user-agent parser ua-parse-v2 (nunchi_analysis.normalize.useragent), for the family and
// version of the operating system and the browser only. Python's ASCII \s holds \v, which RE2's
// does not: the patterns spell it out.

// uaChars is how much of a user agent the parser reads, in characters (UA_PARSE_CHARS).
const uaChars = 8192

const space, nonSpace = `[\t\n\v\f\r ]`, `[^\t\n\v\f\r ]`

var uaBrowsers = []struct {
	family string
	re     *regexp.Regexp
}{
	{"edge", regexp.MustCompile(`\b(?:Edg|EdgA|EdgiOS)/(\d+(?:\.\d+)*)`)},
	{"opera", regexp.MustCompile(`\b(?:OPR|OPT|OPiOS)/(\d+(?:\.\d+)*)`)},
	{"samsung", regexp.MustCompile(`\bSamsungBrowser/(\d+(?:\.\d+)*)`)},
	{"whale", regexp.MustCompile(`\bWhale/(\d+(?:\.\d+)*)`)},
	{"yandex", regexp.MustCompile(`\bYaBrowser/(\d+(?:\.\d+)*)`)},
	{"vivaldi", regexp.MustCompile(`\bVivaldi/(\d+(?:\.\d+)*)`)},
	{"firefox", regexp.MustCompile(`\b(?:Firefox|FxiOS)/(\d+(?:\.\d+)*)`)},
	{"chrome", regexp.MustCompile(`\b(?:HeadlessChrome|Chrome|CriOS)/(\d+(?:\.\d+)*)`)},
	{"safari", regexp.MustCompile(`\bVersion/(\d+(?:\.\d+)*)(?:` + space + `+Mobile/` + nonSpace + `+)?` + space + `+Safari/`)},
}

var (
	uaWindows = regexp.MustCompile(`Windows NT (\d+\.\d+)`)
	uaMac     = regexp.MustCompile(`Mac OS X (\d+[._]\d+(?:[._]\d+)?)`)
	uaIOS     = regexp.MustCompile(`(?:iPhone|CPU) OS (\d+[._]\d+(?:[._]\d+)?)`)
	uaAndroid = regexp.MustCompile(`Android(?:` + space + `+(\d+(?:\.\d+)*))?`)
	uaCrOS    = regexp.MustCompile(`CrOS ` + nonSpace + `+ (\d+(?:\.\d+)*)`)
)

// osFamily is the operating system the platform token claims.
func osFamily(ua string) string {
	switch {
	case uaWindows.MatchString(ua):
		return "windows"
	case strings.Contains(ua, "iPhone") || strings.Contains(ua, "iPad") || strings.Contains(ua, "iPod"):
		if strings.Contains(ua, "iPad") {
			return "ipados"
		}
		return "ios"
	case uaCrOS.MatchString(ua) || strings.Contains(ua, "CrOS"):
		return "chromeos"
	case uaAndroid.MatchString(ua):
		return "android"
	case uaMac.MatchString(ua) || strings.Contains(ua, "Macintosh"):
		return "macos"
	case strings.Contains(ua, "Linux") || strings.Contains(ua, "X11"):
		return "linux"
	}
	return ""
}

// parseUserAgent returns the OS family, the browser family and its version; "" is unknown.
func parseUserAgent(ua string) (os, browser, version string) {
	if ua == "" {
		return "", "", ""
	}
	n := 0
	for i := range ua { // the first uaChars characters, as Python slices a str
		if n == uaChars {
			ua = ua[:i]
			break
		}
		n++
	}
	for _, b := range uaBrowsers {
		if m := b.re.FindStringSubmatch(ua); m != nil {
			browser, version = b.family, m[1]
			break
		}
	}
	return osFamily(ua), browser, version
}
