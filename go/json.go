package gudo

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
)

// object is a JSON object that keeps its keys in insertion order. Field
// declaration order drives form layout, so a Go map (unordered) will not do.
type object struct {
	keys   []string
	values map[string]any
}

func newObject() *object {
	return &object{values: map[string]any{}}
}

// set adds or replaces key, keeping the position of the first insertion.
func (o *object) set(key string, value any) {
	if _, ok := o.values[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.values[key] = value
}

func (o *object) empty() bool { return len(o.keys) == 0 }

// encode writes v as indented JSON. Supported values: nil, bool, string,
// int, float64, []string, []any and *object.
func encode(buf *bytes.Buffer, v any, indent string) error {
	const step = "    "
	switch x := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		buf.WriteString(strconv.FormatBool(x))
	case string:
		writeString(buf, x)
	case int:
		buf.WriteString(strconv.Itoa(x))
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return fmt.Errorf("%v is not a JSON number", x)
		}
		buf.WriteString(strconv.FormatFloat(x, 'f', -1, 64))
	case []string:
		items := make([]any, len(x))
		for i, s := range x {
			items[i] = s
		}
		return encode(buf, items, indent)
	case []any:
		if len(x) == 0 {
			buf.WriteString("[]")
			return nil
		}
		buf.WriteString("[\n")
		for i, item := range x {
			buf.WriteString(indent + step)
			if err := encode(buf, item, indent+step); err != nil {
				return err
			}
			if i < len(x)-1 {
				buf.WriteByte(',')
			}
			buf.WriteByte('\n')
		}
		buf.WriteString(indent + "]")
	case *object:
		if x.empty() {
			buf.WriteString("{}")
			return nil
		}
		buf.WriteString("{\n")
		for i, key := range x.keys {
			buf.WriteString(indent + step)
			writeString(buf, key)
			buf.WriteString(": ")
			if err := encode(buf, x.values[key], indent+step); err != nil {
				return err
			}
			if i < len(x.keys)-1 {
				buf.WriteByte(',')
			}
			buf.WriteByte('\n')
		}
		buf.WriteString(indent + "}")
	default:
		return fmt.Errorf("cannot encode %T as JSON", v)
	}
	return nil
}

func writeString(buf *bytes.Buffer, s string) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s) // a string always encodes
	buf.Write(bytes.TrimRight(b.Bytes(), "\n"))
}

// scalar normalises a default or enum value to a JSON scalar, or reports why
// it cannot be one.
func scalar(v any, allowBool, allowNull bool) (any, error) {
	switch x := v.(type) {
	case nil:
		if allowNull {
			return nil, nil
		}
	case string:
		return x, nil
	case bool:
		if allowBool {
			return x, nil
		}
	case int:
		return x, nil
	case int8:
		return int(x), nil
	case int16:
		return int(x), nil
	case int32:
		return int(x), nil
	case int64:
		return float64(x), nil
	case uint:
		return float64(x), nil
	case uint8:
		return int(x), nil
	case uint16:
		return int(x), nil
	case uint32:
		return float64(x), nil
	case uint64:
		return float64(x), nil
	case float32:
		return float64(x), nil
	case float64:
		return x, nil
	}
	return nil, fmt.Errorf("%#v (%T) is not allowed here", v, v)
}
