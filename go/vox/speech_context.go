package vox

import (
	"math"
	"slices"

	"google.golang.org/protobuf/types/known/structpb"
)

// Optional enrichment never determines whether a transcript can be delivered.
func speechContext(v *structpb.Struct) *SpeechContext {
	fields := v.GetFields()
	if fields["schema_version"].GetNumberValue() != 2 {
		return nil
	}
	sc := &SpeechContext{SchemaVersion: 2, Status: fields["status"].GetStringValue()}
	if !sc.readTracks(fields) {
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
		list := value.GetListValue()
		if list == nil {
			return false
		}
		*dst = make([]Span, len(list.Values))
		for i, item := range list.Values {
			span, ok := readSpan(item.GetStructValue().GetFields(), name)
			if !ok {
				return false
			}
			(*dst)[i] = span
		}
	}
	if value, present := fields["unavailable"]; present {
		list := value.GetListValue()
		if list == nil {
			return false
		}
		sc.Unavailable = make([]string, len(list.Values))
		for i, item := range list.Values {
			sc.Unavailable[i] = item.GetStringValue()
		}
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

func readSpan(fields map[string]*structpb.Value, track string) (Span, bool) {
	label := fields["label"].GetStringValue()
	start, ok := spanTime(fields["start_ms"])
	if !ok || label == "" {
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
