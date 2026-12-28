package vox

import (
	"math"
	"slices"

	"google.golang.org/protobuf/types/known/structpb"
)

// Span identifies a labeled interval in milliseconds.
type Span struct {
	Label   string `json:"label"`
	StartMS int64  `json:"start_ms"`
	EndMS   int64  `json:"end_ms"`
	// Score is the peak value from 0 to 1 inclusive for sound spans and nil for all other spans.
	Score *float64 `json:"score,omitempty"`
}

// SpeechContext contains optional v2 analysis tracks.
// Transcripts retain their text with nil context for absent, malformed or unsupported enrichment.
type SpeechContext struct {
	SchemaVersion int      `json:"schema_version"`
	Status        string   `json:"status"`
	Emotions      []Span   `json:"emotions,omitempty"`
	Vocal         []Span   `json:"vocal,omitempty"`
	Sounds        []Span   `json:"sounds,omitempty"`
	Unavailable   []string `json:"unavailable,omitempty"`
}

// speechContext returns valid v2 enrichment or nil for absent, unsupported or malformed input.
func speechContext(v *structpb.Struct) *SpeechContext {
	fields := v.GetFields()
	version, ok := fields["schema_version"].GetKind().(*structpb.Value_NumberValue)
	if !ok || version.NumberValue != 2 {
		return nil
	}
	status, ok := contextString(fields["status"])
	if !ok {
		return nil
	}
	sc := &SpeechContext{SchemaVersion: 2, Status: status}
	if !sc.readTracks(fields) || !sc.readUnavailable(fields) {
		return nil
	}
	if !sc.validShape() {
		return nil
	}
	return sc
}

func (sc *SpeechContext) readTracks(fields map[string]*structpb.Value) bool {
	for name, dst := range map[string]*[]Span{"emotions": &sc.Emotions, "vocal": &sc.Vocal, "sounds": &sc.Sounds} {
		value, present := fields[name]
		if !present {
			continue
		}
		spans, ok := readSpans(value.GetListValue(), name)
		if !ok {
			return false
		}
		*dst = spans
	}
	return true
}

func readSpans(list *structpb.ListValue, track string) ([]Span, bool) {
	if list == nil {
		return nil, false
	}
	spans := make([]Span, len(list.Values))
	for i, item := range list.Values {
		span, ok := readSpan(item.GetStructValue().GetFields(), track)
		if !ok {
			return nil, false
		}
		spans[i] = span
	}
	return spans, true
}

func (sc *SpeechContext) readUnavailable(fields map[string]*structpb.Value) bool {
	value, exists := fields["unavailable"]
	if !exists {
		return true
	}
	list := value.GetListValue()
	if list == nil {
		return false
	}
	sc.Unavailable = make([]string, len(list.Values))
	for i, item := range list.Values {
		track, ok := contextString(item)
		if !ok {
			return false
		}
		sc.Unavailable[i] = track
	}
	return true
}

func (sc *SpeechContext) validShape() bool {
	speaker := sc.Emotions != nil && sc.Vocal != nil
	noSpeaker := sc.Emotions == nil && sc.Vocal == nil
	sounds := sc.Sounds != nil
	switch sc.Status {
	case "complete":
		return speaker && sounds && sc.Unavailable == nil
	case "partial":
		return (speaker && !sounds && slices.Equal(sc.Unavailable, []string{"sounds"})) ||
			(noSpeaker && sounds && slices.Equal(sc.Unavailable, []string{"speaker"}))
	case "failed":
		return noSpeaker && !sounds && len(sc.Unavailable) == 2 && slices.Contains(sc.Unavailable, "speaker") && slices.Contains(sc.Unavailable, "sounds")
	}
	return false
}

func contextString(value *structpb.Value) (string, bool) {
	text, ok := value.GetKind().(*structpb.Value_StringValue)
	if !ok {
		return "", false
	}
	return text.StringValue, true
}

func readSpan(fields map[string]*structpb.Value, track string) (Span, bool) {
	label, ok := contextString(fields["label"])
	if !ok || label == "" {
		return Span{}, false
	}
	start, ok := spanTime(fields["start_ms"])
	if !ok {
		return Span{}, false
	}
	end, ok := spanTime(fields["end_ms"])
	if !ok || end <= start {
		return Span{}, false
	}
	span := Span{Label: label, StartMS: start, EndMS: end}
	if track == "sounds" {
		value, ok := fields["score"].GetKind().(*structpb.Value_NumberValue)
		if !ok || !(value.NumberValue >= 0 && value.NumberValue <= 1) {
			return Span{}, false
		}
		score := value.NumberValue
		span.Score = &score
	}
	return span, true
}

const maxSafeTimestamp = 1<<53 - 1

func spanTime(v *structpb.Value) (int64, bool) {
	n, ok := v.GetKind().(*structpb.Value_NumberValue)
	if !ok {
		return 0, false
	}
	x := n.NumberValue
	return int64(x), x >= 0 && x <= maxSafeTimestamp && math.Trunc(x) == x
}
