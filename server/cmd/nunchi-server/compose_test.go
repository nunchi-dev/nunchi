package main

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

const deployDir = "../../../deploy/"

// composeFlags returns the flags that deploy/docker-compose.yml starts the server with, where env
// sets its variables.
func composeFlags(t *testing.T, env map[string]string) (args []string) {
	t.Helper()
	file, err := os.ReadFile(deployDir + "docker-compose.yml")
	if err != nil {
		t.Fatal(err)
	}
	service := regexp.MustCompile(`(?ms)^  server:$.*?^  \w`).Find(file)
	variable := regexp.MustCompile(`\$\{(\w+):-([^}]*)\}`)
	for _, m := range regexp.MustCompile(`(?m)^      - (-[a-z0-9-]+=\S*)`).FindAllStringSubmatch(string(service), -1) {
		args = append(args, variable.ReplaceAllStringFunc(m[1], func(v string) string {
			name := variable.FindStringSubmatch(v)
			if set := env[name[1]]; set != "" {
				return set
			}
			return name[2]
		}))
	}
	if len(args) < 10 || strings.Contains(strings.Join(args, " "), "$") {
		t.Fatalf("the flags of the Compose file: %q", args)
	}
	return args
}

// The steps that lead to the certificate of the probe hosts come in the order in which they work:
// the alias is in the zone before the authority asks for it, and the certificate is there before
// the server reads it.
func TestStepsToTheCertificate(t *testing.T) {
	readme, err := os.ReadFile(deployDir + "README.md")
	if err != nil {
		t.Fatal(err)
	}
	_, steps, ok := strings.Cut(string(readme), "#### The certificate of the probe hosts")
	if !ok {
		t.Fatal("the README says nothing of it")
	}
	const start = "docker compose -f deploy/docker-compose.yml -f public.yml up -d"
	for _, step := range []string{"export NUNCHI_DNS_CNAME=", "unset NUNCHI_TLS_CERT NUNCHI_TLS_KEY", start, "acme.sh --issue", "acme.sh --install-cert", "export NUNCHI_TLS_CERT=", start} {
		if _, steps, ok = strings.Cut(steps, step); !ok {
			t.Fatalf("%q does not come where it should", step)
		}
	}
}

// The flags of the Compose file work together, as it is and with the settings that its README
// gives for a public server.
func TestComposeFlags(t *testing.T) {
	readme, err := os.ReadFile(deployDir + "README.md")
	if err != nil {
		t.Fatal(err)
	}
	public := map[string]string{}
	for _, m := range regexp.MustCompile(`(?m)^export (.*)$`).FindAllStringSubmatch(string(readme), -1) {
		for set := range strings.FieldsSeq(m[1]) {
			name, value, _ := strings.Cut(set, "=")
			public[name] = value
		}
	}
	if public["NUNCHI_DNS_ZONE"] == "" || public["NUNCHI_PORT"] == "" {
		t.Fatalf("the settings of the README: %q", public)
	}
	elsewhere := map[string]string{}
	for name, value := range public {
		elsewhere[name] = value
	}
	elsewhere["NUNCHI_PORT"], elsewhere["NUNCHI_ORIGIN"] = "8443", public["NUNCHI_ORIGIN"]+":8443"
	alias := regexp.MustCompile(`(?m)^ +export NUNCHI_DNS_CNAME=(.*)$`).FindStringSubmatch(string(readme))
	if alias == nil {
		t.Fatal("the README has no alias")
	}
	elsewhere["NUNCHI_DNS_CNAME"] = alias[1]
	for name, c := range map[string]struct {
		env       map[string]string
		resolver  bool
		fetchPort int
	}{
		"as it is":        {nil, false, 8443},
		"in public":       {public, true, 443},
		"at another port": {elsewhere, true, 8443},
	} {
		t.Run(name, func(t *testing.T) {
			f, err := parseServe(composeFlags(t, c.env))
			if err != nil {
				t.Fatal(err)
			}
			f.probes.cssCatalog = "../../../packages/css-probes/generated/nunchi-css.v1.json" // its place in the image is another
			s, err := f.probes.settings()
			if err != nil {
				t.Fatal(err)
			}
			if _, err := adminSettings(*f); err != nil {
				t.Error(err)
			}
			if origins, err := parseOrigins("-allowed-origins", f.allowedOrigins); err != nil || len(origins) != 1 {
				t.Errorf("the origins %q, %v", origins, err)
			}
			if resolver := s.flags.probeHostPattern() != ""; resolver != c.resolver || s.flags.dnsFetchPort != c.fetchPort {
				t.Errorf("the resolver probe is on: %v, at port %d", resolver, s.flags.dnsFetchPort)
			}
			if got := f.probes.dnsCNAME["_acme-challenge.r"]; got != strings.TrimPrefix(c.env["NUNCHI_DNS_CNAME"], "_acme-challenge.r=") || len(f.probes.dnsCNAME) > 1 {
				t.Errorf("the aliases are %q", f.probes.dnsCNAME)
			}
			if c.env == nil {
				if _, err := loadTLS(*f); err != nil {
					t.Error(err)
				}
			}
		})
	}
}
