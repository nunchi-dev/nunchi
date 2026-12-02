package contract

// PlanRequest is what the SDK sends before collecting
// (schemas/plan-request.schema.json, docs/specs/dedup.md).
type PlanRequest struct {
	PlanRequestVersion int        `json:"planRequestVersion"`
	SID                string     `json:"sid"`
	Nonce              string     `json:"nonce"`
	SDK                Build      `json:"sdk"`
	RegistryVersion    string     `json:"registryVersion"`
	ConsentLevel       string     `json:"consentLevel,omitempty"`
	EnvDigest          string     `json:"envDigest"`
	Env                EnvSummary `json:"env"`
	LastPlanID         string     `json:"lastPlanId,omitempty"`
}

// EnvSummary is the canonical low-cost environment summary hashed into EnvDigest.
// Screen is [width, height, colorDepth].
type EnvSummary struct {
	UserAgent           string   `json:"userAgent"`
	UABrands            []string `json:"uaBrands,omitempty"`
	Platform            string   `json:"platform"`
	Languages           []string `json:"languages"`
	TimeZone            string   `json:"timeZone"`
	Screen              []int    `json:"screen"`
	DevicePixelRatio    float64  `json:"devicePixelRatio"`
	HardwareConcurrency int      `json:"hardwareConcurrency"`
}

// CollectionPlan is the server's answer to a PlanRequest (schemas/collection-plan.schema.json).
// Collect must encode as an empty array, never null, for the heartbeat and none modes.
type CollectionPlan struct {
	PlanVersion int      `json:"planVersion"`
	PlanID      string   `json:"planId"`
	Mode        string   `json:"mode"`
	Reason      string   `json:"reason"`
	Collect     []string `json:"collect"`
	IssuedAt    string   `json:"issuedAt"`
	ExpiresAt   string   `json:"expiresAt"`
	LockTTLMs   int      `json:"lockTtlMs,omitempty"`
}
