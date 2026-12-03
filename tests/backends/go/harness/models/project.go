package models

// DisplayName is the scenario's append rule: name + " (" + status + ")".
func (m Project) DisplayName() string {
	status := ""
	if m.Status != nil {
		status = *m.Status
	}

	return m.Name + " (" + status + ")"
}
