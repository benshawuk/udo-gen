package models

import "strings"

// DisplayName is the appended display_name: the name and the reference.
func (m Project) DisplayName() string {
	return m.Name + " (" + strings.ToUpper(m.Reference) + ")"
}
