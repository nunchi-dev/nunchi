package ingest

import (
	"strings"
	"testing"
)

// The report's canvas hash is the PNG's core when render.canvas2d version 3 has one: Firefox adds a
// deBG chunk per session and site, so pngSha256 changes while the core does not.
func TestCanvasValueShowsThePNGCore(t *testing.T) {
	png, core := strings.Repeat("ab", 32), strings.Repeat("cd", 32)
	raw := func(cores ...any) object {
		r := object{"variants": []any{
			map[string]any{"name": "fpjs-text", "pngSha256": png},
			map[string]any{"name": "thumbmark", "rgbaSha256": strings.Repeat("ef", 32)},
		}}
		if cores != nil {
			r["pngCore"] = cores
		}
		return r
	}
	value := func(r object) any {
		ev := &evidenceView{client: map[string]*clientRecord{"render.canvas2d": {OK: true, raw: r}}, hasClient: true}
		v, _ := canvasValue(ev)["value"].(object)
		return v["hash"]
	}
	if got := value(raw()); got != png {
		t.Errorf("version 2: hash %v, want the PNG's", got)
	}
	if got := value(raw(map[string]any{"name": "fpjs-text", "sha256": core, "extraChunks": []any{"deBG"}})); got != core {
		t.Errorf("version 3: hash %v, want the core", got)
	}
	if got := value(raw(map[string]any{"name": "fpjs-text", "sha256": nil, "extraChunks": nil})); got != png {
		t.Errorf("unread core: hash %v, want the PNG's", got)
	}
	if got := value(raw(map[string]any{"name": "clientjs", "sha256": core, "extraChunks": []any{}})); got != png {
		t.Errorf("another variant's core: hash %v, want the PNG's", got)
	}
}
