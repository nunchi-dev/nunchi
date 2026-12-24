package match

import "testing"

// An empty ja4 and an empty Accept-Language header are values, as the analysis pipeline keeps
// them; an absent one is missing. Other empty texts are missing in both.
func TestEmptyTextsKept(t *testing.T) {
	headers := func(value any) map[string]any {
		return map[string]any{"headers": []any{map[string]any{"name": "Accept-Language", "value": value}}}
	}
	for _, c := range []struct {
		name    string
		ev      Evidence
		ja4, al Value
	}{
		{"empty", Evidence{Network: map[string]any{"ja4": ""}, Server: map[string]any{"net.http.headers": headers("")}},
			Value{Kind: Text}, Value{Kind: Text}},
		{"absent", Evidence{Network: map[string]any{}, Server: map[string]any{"net.http.headers": map[string]any{"headers": []any{}}}},
			Value{}, Value{}},
		{"a header that is not a text", Evidence{Network: map[string]any{}, Server: map[string]any{"net.http.headers": headers(nil)}},
			Value{}, Value{}},
		{"set", Evidence{Network: map[string]any{"ja4": "q13d"}, Server: map[string]any{"net.http.headers": headers("ko")}},
			TextValue("q13d"), TextValue("ko")},
	} {
		p := Extract(c.ev, "")
		if got := p.get("ja4"); got.Kind != c.ja4.Kind || got.Text != c.ja4.Text {
			t.Errorf("%s: ja4 = %+v", c.name, got)
		}
		if got := p.get("acceptLanguage"); got.Kind != c.al.Kind || got.Text != c.al.Text {
			t.Errorf("%s: acceptLanguage = %+v", c.name, got)
		}
	}
	// An empty time zone stays missing, as _text has it.
	p := Extract(Evidence{Client: map[string]any{"env.intl": map[string]any{"timeZone": ""}}}, "")
	if got := p.get("timeZone"); got.Kind != Missing {
		t.Errorf("empty time zone = %+v", got)
	}
}
