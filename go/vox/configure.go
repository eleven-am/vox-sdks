package vox

type recognitionSettings struct {
	timestamps    bool
	speechContext bool
}

func recognitionFrom(o SessionConfig) recognitionSettings {
	return recognitionSettings{o.IncludeWordTimestamps, o.SpeechContext}
}

type configuration struct {
	settings recognitionSettings
	answer   chan error
}

// Configure serializes session updates and waits for SessionCreated or a Rejected error.
// The original event is also delivered on Events. There is no independent update timeout.
// Canceling the call context stops the wait and ends the call.
func (a *Call) Configure(o SessionConfig) error {
	if err := validateRate(o.SampleRate); err != nil {
		return err
	}
	select {
	case a.configSlot <- struct{}{}:
	case <-a.done:
		return a.ended()
	}
	defer func() { <-a.configSlot }()
	update := &configuration{recognitionFrom(o), make(chan error, 1)}
	a.pendingMu.Lock()
	a.update = update
	a.pendingMu.Unlock()
	defer a.clearUpdate()
	if err := a.send(a.commands.update(o.message())); err != nil {
		return err
	}
	select {
	case err := <-update.answer:
		return err
	case <-a.done:
		select {
		case err := <-update.answer:
			return err
		default:
			return a.ended()
		}
	}
}

func (a *Call) ended() error {
	if a.terminal != nil {
		return a.terminal
	}
	return failure(Closed, "call ended")
}

func (a *Call) clearUpdate() {
	a.pendingMu.Lock()
	defer a.pendingMu.Unlock()
	a.update = nil
}

func (a *Call) snapshotConfig(e Event) {
	created, ok := e.(*SessionCreated)
	if !ok {
		return
	}
	a.pendingMu.Lock()
	defer a.pendingMu.Unlock()
	if a.update != nil {
		a.applied = a.update.settings
	}
	created.recognition = a.applied
	if created.SampleRate != 0 {
		a.sampleRate.Store(created.SampleRate)
	}
}

func (a *Call) resolve(e Event) {
	a.pendingMu.Lock()
	defer a.pendingMu.Unlock()
	switch v := e.(type) {
	case *SessionCreated:
		a.answerUpdate(nil)
	case *ResponseCreated:
		a.answerStart(v.GenerationId, Accepted{v.GenerationId, v.ResponseId, v.Output})
	case *ConversationError:
		a.reject(Rejected(*v))
	}
}

func (a *Call) reject(err Rejected) {
	if err.GenerationID != "" {
		a.answerStart(err.GenerationID, err)
		return
	}
	a.answerUpdate(err)
}

func (a *Call) answerStart(id string, result StartResult) {
	select {
	case a.pending[id] <- result:
	default:
	}
}

func (a *Call) answerUpdate(err error) {
	if a.update != nil {
		a.update.answer <- err
		a.update = nil
	}
}
