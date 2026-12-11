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
	// Probes is nil when the plan carries no probe parameters.
	Probes *ProbeParameters `json:"probes,omitempty"`
}

// ProbeParameters are the probe values the server derives from the plan request's page nonce
// (docs/specs/dedup.md, "Probe parameters"): ICEServers when the plan collects media.ice, the
// others when its mode is full, and each only when the server runs the probe.
// CSSProbeStylesheetURL is a path relative to the URL of the plan request, without a leading slash
// ("cp/<nonce>-<tag>/<version>/s.css"): the SDK resolves it against that URL, so it works behind
// any host or path prefix. The other values are used as given.
type ProbeParameters struct {
	ICEServers            []ICEServer `json:"iceServers,omitempty"`
	ResolverProbeURL      string      `json:"resolverProbeUrl,omitempty"`
	CSSProbeStylesheetURL string      `json:"cssProbeStylesheetUrl,omitempty"`
}

// ICEServer is passed unchanged to RTCPeerConnection. TURN servers carry TURN REST API credentials:
// Username "<expiry in Unix seconds>:<nonce>", Credential base64(HMAC-SHA1(secret, Username)).
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}
