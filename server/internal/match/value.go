package match

import (
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// Kind is the type of a profile value.
type Kind uint8

// Kinds of values. A list keeps its order (navigator.languages), a set does not.
const (
	Missing Kind = iota
	Text
	Number
	List
	Set
)

// Value is one profile attribute. A list holds its canonical JSON in Text, which equality
// compares, and its string members in Items; a set holds its distinct members, sorted, in Items.
type Value struct {
	Kind   Kind
	Text   string
	Number float64
	Items  []string
}

// TextValue, NumberValue, ListValue and SetValue make values; an empty text is missing.
func TextValue(s string) Value {
	if s == "" {
		return Value{}
	}
	return Value{Kind: Text, Text: s}
}

// NumberValue makes a number; a non-finite one is missing.
func NumberValue(f float64) Value {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return Value{}
	}
	return Value{Kind: Number, Number: f}
}

// ListValue makes a list of JSON values (decoded as encoding/json decodes into any).
func ListValue(items []any) Value {
	text, err := canonjson.Marshal(items)
	if err != nil {
		return Value{}
	}
	v := Value{Kind: List, Text: string(text), Items: []string{}}
	for _, item := range items {
		if s, ok := item.(string); ok {
			v.Items = append(v.Items, s)
		}
	}
	return v
}

// SetValue makes a set of strings; it may be empty.
func SetValue(items []string) Value {
	s := slices.Clone(items)
	slices.Sort(s)
	return Value{Kind: Set, Items: slices.Compact(s)}
}

// equal is Python's == between two values of a profile.
func (v Value) equal(o Value) bool {
	if v.Kind != o.Kind {
		return false
	}
	switch v.Kind {
	case Text, List:
		return v.Text == o.Text
	case Number:
		return v.Number == o.Number
	case Set:
		return slices.Equal(v.Items, o.Items)
	}
	return true
}

// MarshalJSON writes a text as a string, a number as a number, a list as its JSON array and a set
// as {"set": [members]}; a missing value is null.
func (v Value) MarshalJSON() ([]byte, error) {
	switch v.Kind {
	case Text:
		return json.Marshal(v.Text)
	case Number:
		return json.Marshal(v.Number)
	case List:
		return []byte(v.Text), nil
	case Set:
		return json.Marshal(struct {
			Set []string `json:"set"`
		}{v.Items})
	}
	return []byte("null"), nil
}

// UnmarshalJSON reads what MarshalJSON writes. A set's members must be strings.
func (v *Value) UnmarshalJSON(data []byte) error {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	switch x := raw.(type) {
	case nil:
		*v = Value{}
	case string:
		*v = TextValue(x)
	case float64:
		*v = NumberValue(x)
	case []any:
		*v = ListValue(x)
	case map[string]any:
		members, ok := x["set"].([]any)
		if !ok || len(x) != 1 {
			return errors.New("match: a set is {\"set\": [strings]}")
		}
		items := make([]string, 0, len(members))
		for _, m := range members {
			s, ok := m.(string)
			if !ok {
				return errors.New("match: a set's members are strings")
			}
			items = append(items, s)
		}
		*v = SetValue(items)
	default:
		return errors.New("match: a value is a string, a number, an array or a set")
	}
	return nil
}

// Profile is one observation as the matcher sees it (match-profile-v1). Attrs maps attribute
// names to values; a missing value is left out. StoredID is the first-party identifier the server
// read, if any; ObservedAt may be zero (unknown).
type Profile struct {
	Attrs       map[string]Value `json:"attributes"`
	StoredID    string           `json:"storedId,omitempty"`
	ObservedAt  time.Time        `json:"observedAt,omitzero"`
	PrivateMode bool             `json:"privateMode,omitempty"`
	Sealed      bool             `json:"sealed,omitempty"`
}

// get returns an attribute, or a missing value.
func (p *Profile) get(name string) Value {
	if p == nil || p.Attrs == nil {
		return Value{}
	}
	return p.Attrs[name]
}

// set stores an attribute, leaving out a missing value.
func (p *Profile) set(name string, v Value) {
	if v.Kind == Missing {
		return
	}
	if p.Attrs == nil {
		p.Attrs = map[string]Value{}
	}
	p.Attrs[name] = v
}

func (v Value) String() string {
	data, _ := v.MarshalJSON()
	return strings.TrimSpace(string(data))
}
