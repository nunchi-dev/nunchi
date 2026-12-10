package ingest

import (
	"bytes"
	"embed"
	"fmt"
	"io/fs"
	"slices"

	"github.com/santhosh-tekuri/jsonschema/v6"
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
	for _, id := range ids {
		sch, err := c.Compile(id)
		if err != nil {
			return nil, fmt.Errorf("ingest: compile %s: %w", id, err)
		}
		v.schemas[id] = sch
	}
	return v, nil
}

// Declares reports whether the schema with the given id declares a top-level property.
func (v *Validator) Declares(schemaID, property string) bool {
	sch, ok := v.schemas[schemaID]
	return ok && sch.Properties[property] != nil
}

// Validate checks a JSON document against the schema with the given id.
func (v *Validator) Validate(schemaID string, doc []byte) error {
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(doc))
	if err != nil {
		return err
	}
	return v.ValidateValue(schemaID, value)
}

// ValidateValue is Validate for a document that is decoded already, its numbers as json.Number.
func (v *Validator) ValidateValue(schemaID string, value any) error {
	sch, ok := v.schemas[schemaID]
	if !ok {
		return fmt.Errorf("ingest: unknown schema %s", schemaID)
	}
	return sch.Validate(value)
}
