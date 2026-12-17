// Package match is visitor linking v0 (match-v0, analysis/docs/matching.md) on the capture server.
//
// The analysis library (nunchi_analysis.matching) is the definition: profiles (match-profile-v1)
// and the engine. This package ports both so that the server can answer a re-visit test with a
// score; the shared vectors in analysis/tests/vectors/match-v0.vectors.json pin the profiles and
// decisions that both must produce, scores included bit for bit.
//
// Three things are the server's own:
//
//   - The canvas and audio L1 hashes and the canvas noise verdict are taken from the analysis
//     worker's documents (derived/fingerprints.json), which compute them as the library does.
//   - Seal turns a profile into the form a re-visit test saves for 15 minutes: digests of the
//     text and list values and of each set member, the numbers, the browser version and the noise
//     verdict as they are. Match compares sealed profiles as it compares raw ones.
//   - A set of more than MaxSetMembers members is not held by a sealed profile, so that a client
//     that writes its own payload cannot make a test large.
package match
