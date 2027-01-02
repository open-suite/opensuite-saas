package main

import (
	"fmt"
	"strings"
)

// Messages with files. One message is one event whatever it carries, as the
// app sends it (contentOf and partsOf in web/src/lib/chat-rel.js, which says
// why): a single file is the standard file message with the text as its
// caption, several are a gallery. Keep the two in step.

const (
	chatGallery  = "dm.filament.gallery"
	chatMaxFiles = 20 // MAX_FILES in web/src/lib/chat-drafts.js
)

type chatFile struct {
	Name, Type, URI string
	Size            int64
}

// chatContent is the event content for a text and uploaded files.
func chatContent(text string, files []chatFile) map[string]any {
	if len(files) == 0 {
		return map[string]any{"msgtype": "m.text", "body": text}
	}
	items := []map[string]any{}
	names := []string{}
	for _, f := range files {
		kind := "m.file"
		if strings.HasPrefix(f.Type, "image/") {
			kind = "m.image"
		}
		items = append(items, map[string]any{"itemtype": kind, "body": f.Name, "url": f.URI, "info": map[string]any{"mimetype": f.Type, "size": f.Size}})
		names = append(names, f.Name)
	}
	if len(files) == 1 {
		c := items[0]
		c["msgtype"] = c["itemtype"]
		delete(c, "itemtype")
		if text != "" {
			c["body"], c["filename"] = text, files[0].Name
		}
		return c
	}
	if text == "" {
		text = strings.Join(names, ", ")
	}
	return map[string]any{"msgtype": chatGallery, "body": text, "itemtypes": items}
}

// chatPart is one file of a message as it was received.
type chatPart struct {
	Kind, Name, URI string
	Type, Size      any
}

func chatPartOf(c map[string]any, kind any) *chatPart {
	p := &chatPart{}
	p.Kind, _ = kind.(string)
	p.URI, _ = c["url"].(string)
	switch p.Kind {
	case "m.image", "m.file", "m.video", "m.audio":
	default:
		return nil
	}
	if p.Name, _ = c["filename"].(string); p.Name == "" {
		p.Name, _ = c["body"].(string)
	}
	if info, _ := c["info"].(map[string]any); info != nil {
		p.Type, p.Size = info["mimetype"], info["size"]
	}
	return p
}

// chatParts reads a message's content: its text and its files.
func chatParts(c map[string]any) (string, []*chatPart) {
	body, _ := c["body"].(string)
	if c["msgtype"] == chatGallery || c["msgtype"] == "m.gallery" {
		var files []*chatPart
		var names []string
		items, _ := c["itemtypes"].([]any)
		for _, it := range items {
			item, _ := it.(map[string]any)
			if p := chatPartOf(item, item["itemtype"]); p != nil {
				files = append(files, p)
				names = append(names, p.Name)
			}
		}
		if len(files) > 0 && body == strings.Join(names, ", ") {
			body = ""
		}
		return body, files
	}
	if p := chatPartOf(c, c["msgtype"]); p != nil {
		if name, _ := c["filename"].(string); name == "" || name == body {
			body = ""
		}
		return body, []*chatPart{p}
	}
	return body, nil
}

// chatLine is a message in one line, for a notification.
func chatLine(c map[string]any) string {
	text, files := chatParts(c)
	text = strings.TrimSpace(text)
	if len(files) == 0 {
		return text
	}
	photos := true
	for _, f := range files {
		photos = photos && f.Kind == "m.image"
	}
	line := "Sent a photo"
	switch {
	case photos && len(files) > 1:
		line = fmt.Sprintf("Sent %d photos", len(files))
	case !photos && len(files) > 1:
		line = fmt.Sprintf("Sent %d files", len(files))
	case !photos && text == "":
		return "Sent a file: " + files[0].Name
	case !photos:
		line = "Sent a file"
	}
	if text != "" {
		line += ": " + text
	}
	return line
}
