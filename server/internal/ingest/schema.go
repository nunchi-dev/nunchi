package ingest

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strconv"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// The schemas are copies of schemas/*.schema.json (the normative contract), embedded so the
// server validates without the repository at hand. TestEmbeddedSchemasMatchContract fails when a
// copy drifts; refresh them with `go generate ./internal/ingest`.
//
//go:generate sh -c "cp ../../../schemas/*.schema.json schemas/"
//go:embed schemas/*.schema.json
var schemaFS embed.FS

// Schema ids ($id) of the contract schemas.
const (
	SchemaCollectPayload = "urn:nunchi:schema:collect-payload:1"
	SchemaPlanRequest    = "urn:nunchi:schema:plan-request:1"
	SchemaCollectionPlan = "urn:nunchi:schema:collection-plan:1"
	SchemaEvidenceBundle = "urn:nunchi:schema:evidence-bundle:1"
	SchemaEnvSpec        = "urn:nunchi:schema:env-spec:1"
	SchemaVisitorReport  = "urn:nunchi:schema:visitor-report:1"
	SchemaReportStats    = "urn:nunchi:schema:report-stats:1"
	// SchemaAnomalyPage is report-stats' $defs/anomalyPage: {items, next}.
	SchemaAnomalyPage = SchemaReportStats + "#/$defs/anomalyPage"
	// SchemaRevisitResult is visitor-report's $defs/revisitResult, a re-visit test's result.
	SchemaRevisitResult = SchemaVisitorReport + "#/$defs/revisitResult"
)

// Validator validates documents against the contract schemas (JSON Schema 2020-12, formats
// asserted).
type Validator struct {
	schemas map[string]*jsonschema.Schema
}

// NewValidator compiles the embedded contract schemas.
func NewValidator() (*Validator, error) {
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	files, err := fs.Glob(schemaFS, "schemas/*.schema.json")
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, name := range files {
		data, err := schemaFS.ReadFile(name)
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(data))
		if err != nil {
			return nil, fmt.Errorf("ingest: %s: %w", name, err)
		}
		id, _ := doc.(map[string]any)["$id"].(string)
		if id == "" {
			return nil, fmt.Errorf("ingest: %s has no $id", name)
		}
		if err := c.AddResource(id, doc); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	v := &Validator{schemas: make(map[string]*jsonschema.Schema, len(ids))}
	if slices.Contains(ids, SchemaReportStats) {
		ids = append(ids, SchemaAnomalyPage)
	}
	if slices.Contains(ids, SchemaVisitorReport) {
		ids = append(ids, SchemaRevisitResult)
	}
	for _, id := range ids {
		sch, err := c.Compile(id)
		if err != nil {
			return nil, fmt.Errorf("ingest: compile %s: %w", id, err)
		}
		v.schemas[id] = sch
	}
	return v, nil
}

// Validate checks a JSON document against the schema with the given id.
func (v *Validator) Validate(schemaID string, doc []byte) error {
	value, err := decodeRounded(doc)
	if err != nil {
		return err
	}
	return v.ValidateValue(schemaID, value)
}

// decodeRounded decodes one JSON value, its numbers as roundNumbers leaves them.
func decodeRounded(text []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(text))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, err
	}
	if len(bytes.TrimLeft(text[dec.InputOffset():], " \t\r\n")) > 0 {
		return nil, errors.New("data follows the JSON value")
	}
	return value, roundNumbers(value)
}

// roundNumbers replaces the numbers of a decoded document by the doubles they mean, in canonical
// form: 1e-999999 is 0, and 1e400 is an error. The schema library computes with a number as it is
// written, exactly, which takes milliseconds for a few characters such as 1e-999999 and panics
// for 1e1000001.
func roundNumbers(value any) error {
	round := func(v any) (any, error) {
		number, ok := v.(json.Number)
		if !ok {
			return v, roundNumbers(v)
		}
		f, err := strconv.ParseFloat(string(number), 64)
		if err != nil {
			return nil, fmt.Errorf("the number %.32s is not a double", number)
		}
		text, err := canonjson.FormatNumber(f)
		return json.Number(text), err
	}
	var err error
	switch v := value.(type) {
	case []any:
		for i := range v {
			if v[i], err = round(v[i]); err != nil {
				return err
			}
		}
	case map[string]any:
		for name := range v {
			if v[name], err = round(v[name]); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidateValue is Validate for a document that is decoded already, its numbers as json.Number in
// canonical form (roundNumbers).
func (v *Validator) ValidateValue(schemaID string, value any) error {
	sch, ok := v.schemas[schemaID]
	if !ok {
		return fmt.Errorf("ingest: unknown schema %s", schemaID)
	}
	err := sch.Validate(value)
	// One of its errors says enough: there may be one for each value of the document.
	var first *jsonschema.ValidationError
	if !errors.As(err, &first) {
		return err
	}
	for len(first.Causes) > 0 {
		first = first.Causes[0]
	}
	return first
}
