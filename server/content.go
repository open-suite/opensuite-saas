package main

// Reading and writing what is inside documents, spreadsheets and
// presentations. The content engine (engine.go) does the format work; this
// file decides who may do what, fetches a document's state, and feeds the
// engine's answer back through the same path as a browser's edit
// (applyUpdate), so it is stored, versioned, indexed for search and sent to
// everyone who has the document open, and merges with what they are typing.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"html"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type engineState struct {
	Base    string   `json:"base"`
	Updates []string `json:"updates"`
}

// framesState turns stored frames (versions.go stateFrames) into the form the
// engine takes: the base snapshot and the updates in server order, without
// the ids their authors tagged them with.
func framesState(frames []byte) (engineState, bool) {
	st := engineState{Updates: []string{}}
	for pos := 0; pos < len(frames); {
		n, used := readVarint(frames[pos:])
		if used <= 0 || pos+used+int(n) > len(frames) || n == 0 {
			return st, false
		}
		msg := frames[pos+used : pos+used+int(n)]
		pos += used + int(n)
		_, skip := readVarint(msg[1:])
		body := msg[1+skip:]
		switch msg[0] {
		case msgBase:
			st.Base = base64.StdEncoding.EncodeToString(body)
		case msgUpdate:
			if len(body) > 8 {
				st.Updates = append(st.Updates, base64.StdEncoding.EncodeToString(body[8:]))
			}
		}
	}
	return st, true
}

// docState is a document's state for the engine and the sequence it stands
// at, read under the room's lock so that no update or compaction lands
// between the snapshot and the log.
func (s *Server) docState(id string) (st engineState, at int64, found bool) {
	rm := s.hub.room(id)
	rm.mu.Lock()
	frames, _, found := s.stateFrames(id)
	at = rm.seq
	rm.mu.Unlock()
	s.hub.release(rm)
	if !found {
		return engineState{}, 0, false
	}
	st, found = framesState(frames)
	return st, at, found
}

// content runs an engine request for a member, answering its questions
// within the member's organisation, and reports failure on w.
func (s *Server) content(w http.ResponseWriter, r *http.Request, u *User, op string, args any, out any) bool {
	res, err := s.engine.run(r.Context(), op, args, func(call string, raw json.RawMessage) any {
		switch call {
		case "linkFind":
			var a struct{ Name string }
			json.Unmarshal(raw, &a)
			doc, title, problem := s.findSheet(u, a.Name, r.PathValue("id"))
			return map[string]string{"doc": doc, "title": title, "problem": problem}
		case "blob":
			var a struct{ Src string }
			json.Unmarshal(raw, &a)
			return s.blobForEngine(u, a.Src)
		case "store":
			var a struct{ Name, Mime, Data string }
			json.Unmarshal(raw, &a)
			data, err := base64.StdEncoding.DecodeString(a.Data)
			if err != nil {
				return nil
			}
			id, code, _ := s.storeBlob(u, "", a.Name, a.Mime, bytes.NewReader(data))
			if code != 0 {
				return nil
			}
			return map[string]string{"url": "/api/blobs/" + id}
		}
		return nil
	})
	if err != nil {
		if msg, refused := err.(engineError); refused {
			fail(w, 422, string(msg))
		} else {
			fail(w, 503, "Documents can't be read or changed through the API right now. Try again shortly.")
		}
		return false
	}
	if json.Unmarshal(res, out) != nil {
		fail(w, 500, "The content engine gave an unexpected answer.")
		return false
	}
	return true
}

var blobSrc = regexp.MustCompile(`^/api/(?:v1/)?blobs/([a-z0-9]{20})$`)

func (s *Server) blobForEngine(u *User, src string) any {
	m := blobSrc.FindStringSubmatch(src)
	if m == nil {
		return nil
	}
	var mime string
	if s.r.QueryRow(`SELECT mime FROM blobs WHERE id = ? AND org_id = ?`, m[1], u.OrgID).Scan(&mime) != nil {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(s.cfg.DataDir, "blobs", m[1]))
	if err != nil {
		return nil
	}
	out := map[string]any{"data": base64.StdEncoding.EncodeToString(data), "mime": normType(mime)}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(data)); err == nil {
		out["w"], out["h"] = cfg.Width, cfg.Height
	}
	return out
}

// writeUpdate stores an update made on the member's behalf and sends it to
// everyone with the document open, exactly as if their browser had sent it.
// at is the sequence of the state the engine made it from (docState). An
// ordered document takes the update only while it still stands at that
// sequence: a spreadsheet diff made from an older state would land on the
// wrong cells. It then reports false, and the caller reads the state and
// runs the engine again. Other documents merge whatever came in between.
// text is the document's plain text afterwards, for the search index; a
// change beside the text (a comment) passes nil and leaves the index be.
// The index has the text when this returns, so a caller that writes and then
// searches finds what it wrote.
func (s *Server) writeUpdate(u *User, id, update string, text *string, at int64) bool {
	rm := s.hub.room(id)
	defer s.hub.release(rm)
	if data, err := base64.StdEncoding.DecodeString(update); err == nil && len(data) > 0 {
		rm.mu.Lock()
		moved := rm.ordered && rm.seq != at
		if !moved {
			s.put(rm, nil, u.ID, append([]byte(newID(8)), data...))
		}
		rm.mu.Unlock()
		if moved {
			return false
		}
	}
	if text != nil {
		s.indexText(rm, []byte(*text))
		s.indexed(id)
	}
	return true
}

// writeTries is how often an API write to an ordered document reads the
// state again after someone else's edit got in first.
const writeTries = 6

type engineWrite struct {
	Update string `json:"update"`
	Text   string `json:"text"`
	// What the write made a spreadsheet read from others: link -> areas.
	Reads map[string][]string `json:"reads"`
}

// docFor checks access for content operations; need is what the caller wants
// to do: read, edit or comment.
func (s *Server) contentDoc(w http.ResponseWriter, r *http.Request, u *User, kind, need string) (string, bool) {
	id := r.PathValue("id")
	role, k := s.docRole(u, id)
	switch {
	case role == "":
		fail(w, 404, "That document doesn't exist, or you can't open it.")
	case kind != "" && k != kind:
		fail(w, 409, "That is a "+kindNames[k]+"; this operation is for a "+kindNames[kind]+".")
	case need == "edit" && !canEdit(role):
		fail(w, 403, "You can read this document but not change it.")
	case need == "comment" && !canWrite(role, k):
		fail(w, 403, "You can read this document but not comment on it.")
	default:
		return k, true
	}
	return "", false
}

var kindNames = map[string]string{"doc": "text document", "sheet": "spreadsheet", "slides": "presentation"}

func (s *Server) stateOf(w http.ResponseWriter, id string) (engineState, bool) {
	st, _, found := s.stateAt(w, id)
	return st, found
}

// stateAt is stateOf for a caller that goes on to write: it also returns the
// sequence to hand to writeUpdate.
func (s *Server) stateAt(w http.ResponseWriter, id string) (engineState, int64, bool) {
	st, at, found := s.docState(id)
	if !found {
		fail(w, 404, "That document doesn't exist.")
	}
	return st, at, found
}

// busy answers a write that lost to other edits writeTries times running.
func busy(w http.ResponseWriter) {
	fail(w, 409, "This spreadsheet is being changed too quickly to edit through the API right now. Try again in a moment.")
}

// --- formats ------------------------------------------------------------------

// pandoc converts with the same sandboxed tool as /api/convert.
func (s *Server) pandoc(ctx context.Context, from, to string, in []byte) ([]byte, error) {
	return convertFile(ctx, from, to, in)
}

func textHTML(text string) string {
	var out strings.Builder
	for _, para := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n\n") {
		out.WriteString("<p>" + strings.ReplaceAll(html.EscapeString(para), "\n", "<br>") + "</p>")
	}
	return out.String()
}

// toHTML reads text an agent wrote into the HTML the editor understands.
func (s *Server) toHTML(ctx context.Context, format, content string) (string, error) {
	switch format {
	case "", "markdown":
		out, err := s.pandoc(ctx, "md", "html", []byte(content))
		return string(out), err
	case "html":
		return content, nil
	case "text":
		return textHTML(content), nil
	}
	return "", engineError("format is markdown, html or text.")
}

var imgSrc = regexp.MustCompile(`(<img[^>]*\ssrc=")(/api/blobs/[a-z0-9]{20})(")`)

// pictures rewrites the addresses of pictures in a document: for reading
// through the API (where /api/v1/blobs answers to the same credentials), or
// inlined for a file that has to stand on its own.
func (s *Server) pictures(r *http.Request, u *User, h string, inline bool) string {
	return imgSrc.ReplaceAllStringFunc(h, func(m string) string {
		parts := imgSrc.FindStringSubmatch(m)
		if !inline {
			return parts[1] + baseURL(r) + strings.Replace(parts[2], "/api/", "/api/v1/", 1) + parts[3]
		}
		b, _ := s.blobForEngine(u, parts[2]).(map[string]any)
		if b == nil {
			return m
		}
		return parts[1] + "data:" + b["mime"].(string) + ";base64," + b["data"].(string) + parts[3]
	})
}

// --- operations -----------------------------------------------------------------

func (s *Server) contentOps() []*apiOp {
	id := pathParam("id", "Document id.")
	thread := pathParam("thread", "Comment thread id.")
	commentSchema := object(js{
		"id":       str("Thread id."),
		"quote":    str("The text it is about."),
		"author":   object(js{"id": str(""), "name": str("")}),
		"at":       integer("Unix milliseconds."),
		"text":     str(""),
		"resolved": anyObject("Who resolved it and when, or null."),
		"replies":  array(object(js{"id": str(""), "author": object(js{"id": str(""), "name": str("")}), "at": integer(""), "text": str("")}), ""),
	}, "id", "text")
	slideOp := object(js{
		"op":       enum("What to do.", "addSlide", "setText", "setNotes", "moveSlide", "deleteSlide", "setTheme"),
		"slide":    str("Slide id (setText, setNotes, moveSlide, deleteSlide)."),
		"element":  str("Element id of a text box (setText)."),
		"text":     str("New text of the box (setText)."),
		"layout":   str("Layout of a new slide (addSlide), e.g. title, title-body; read_slides lists those in use."),
		"title":    str("Title of a new slide (addSlide)."),
		"body":     str("Body text of a new slide; lines starting with \"- \" become bullets (addSlide)."),
		"notes":    str("Speaker notes (addSlide, setNotes)."),
		"position": integer("1-based position (addSlide, moveSlide); default the end."),
		"theme":    str("Theme id (setTheme)."),
	}, "op")
	sheetOp := object(js{
		"op": enum("What to do.", "format", "clearFormatting", "merge", "unmerge", "freeze", "resize", "insertRows", "deleteRows", "insertColumns", "deleteColumns",
			"addSheet", "renameSheet", "deleteSheet", "sort", "filter", "removeFilter", "addFilterView", "removeFilterView", "conditionalFormat", "removeConditionalFormat",
			"validation", "clearValidation", "note", "clearNotes", "addPicture", "removePicture", "pageSetup", "pivot", "updatePivot", "removePivot", "replace", "connectLink", "breakLink"),
		"link":          str("connectLink, breakLink: the title of a linked spreadsheet (get_sheet_setup). breakLink turns the formulas that read it into the values they show."),
		"to":            str("connectLink: title or id of the spreadsheet to read instead, which you can open."),
		"sheet":         str("The sheet this op works on (name or 0-based index); default the request's sheet."),
		"range":         str("Cells it applies to (format, clearFormatting, merge, unmerge, sort, filter, addFilterView, conditionalFormat, validation, clearValidation, note, clearNotes); addPicture: the cell its corner goes to."),
		"bold":          boolean("format"),
		"italic":        boolean("format"),
		"underline":     boolean("format"),
		"strikethrough": boolean("format"),
		"font":          str("format: font family such as Georgia; empty for the default."),
		"size":          integer("format: font size in points."),
		"color":         str("format: text colour, #rrggbb."),
		"fill":          str("format: fill colour, #rrggbb; empty for none."),
		"align":         enum("format", "left", "center", "right", "general"),
		"valign":        enum("format", "top", "middle", "bottom"),
		"wrap":          enum("format", "overflow", "wrap", "clip"),
		"numberFormat":  str("format: an Excel number format such as #,##0.00 or 0%."),
		"borders":       enum("format", "all", "outer", "bottom", "top", "left", "right", "inner", "none"),
		"rows":          js{"description": "freeze: rows to freeze. resize: rows such as \"2:5\". pivot/updatePivot: column letters to group rows by.", "type": []string{"integer", "string", "array"}},
		"columns":       js{"description": "freeze: columns to freeze. resize: columns such as \"A:C\". pivot/updatePivot: at most one column letter to spread across.", "type": []string{"integer", "string", "array"}},
		"width":         integer("resize: column width in pixels. addPicture: its width (default 320)."),
		"height":        integer("resize: row height in pixels. addPicture: its height (default 240)."),
		"at":            js{"description": "insertRows/deleteRows: row number. insertColumns/deleteColumns: column letter.", "type": []string{"integer", "string"}},
		"count":         integer("insert/delete: how many (default 1)."),
		"name":          str("addSheet, renameSheet, addFilterView: the name."),
		"header":        boolean("sort: the range's first row is headings and stays put."),
		"by":            array(object(js{"column": str("Column letter."), "desc": boolean("Z to A.")}, "column"), "sort: columns to sort by, in order."),
		"criteria":      anyObject("filter, addFilterView: by column letter, {hidden: [shown values to hide], condition: {op, a, b}}."),
		"id":            str("removeFilterView, updatePivot, removePivot, removeConditionalFormat, removePicture: the item's id (get_sheet_setup). conditionalFormat: a rule's id to replace it."),
		"cond": enum("conditionalFormat: when the formatting applies.", "GreaterThan", "GreaterThanOrEqual", "LessThan", "LessThanOrEqual", "Equal", "NotEqual", "Between", "NotBetween",
			"Contains", "DoesNotContain", "BeginsWith", "EndsWith", "Equals", "Blanks", "NotBlanks", "DuplicateValues"),
		"a":      str("conditionalFormat: the value to compare with."),
		"b":      str("conditionalFormat: the second value (Between, NotBetween)."),
		"format": object(js{"bold": boolean(""), "italic": boolean(""), "strikethrough": boolean(""), "color": str("#rrggbb"), "fill": str("#rrggbb")}),
		"scale":  object(js{"min": str("Colour of the lowest value."), "mid": str("Colour of the median (optional)."), "max": str("Colour of the highest value.")}),
		"rule": anyObject("validation: {type: \"list\", values: [...]}, {type: \"range\", source: \"Sheet2!A2:A20\"}, {type: \"checkbox\"}, {type: \"number\", op, a, b} " +
			"(op: between, gt, gte, lt, lte, eq, ne), {type: \"text\", op: contains|notContains|is, a} or {type: \"any\"} (accepts anything, only shows help)."),
		"strict":      boolean("validation: refuse other input (default true); false only marks it."),
		"help":        str("validation: help text shown when the cell is selected and when input is refused."),
		"text":        str("note: the note on the range's first cell; empty removes it."),
		"author":      str("note: who it is from (optional)."),
		"url":         str("addPicture: an uploaded picture's address, /api/blobs/<id>."),
		"alt":         str("addPicture: what it shows, for people who cannot see it."),
		"orientation": enum("pageSetup: how the sheet prints from a downloaded file.", "portrait", "landscape"),
		"fitToWidth":  integer("pageSetup: fit the printed sheet to this many pages across; 0 for as many as it takes."),
		"fitToHeight": integer("pageSetup: pages down, as fitToWidth."),
		"source":      str("pivot, updatePivot: the data, headings in its first row, e.g. Sheet1!A1:D200."),
		"values":      array(object(js{"column": str("Column letter."), "fn": enum("", "SUM", "COUNT", "AVERAGE", "MIN", "MAX")}, "column"), "pivot/updatePivot: what to summarise."),
		"filters":     anyObject("pivot/updatePivot: by column letter, the values to leave out."),
		"find":        str("replace: text or pattern to find."),
		"replace":     str("replace: what to put instead."),
		"matchCase":   boolean("replace"),
		"wholeCell":   boolean("replace: the whole cell must match."),
		"regex":       boolean("replace: find is a regular expression."),
		"formulas":    boolean("replace: also search and change formulas."),
		"allSheets":   boolean("replace: every sheet, not just this one."),
		"deleteSheet": boolean("removePivot: also delete the pivot table's sheet (default true)."),
	}, "op")
	pageSchema := object(js{
		"size":        enum("Paper. Default a4.", "a4", "letter", "legal", "a5", "a3"),
		"orientation": enum("Default portrait.", "portrait", "landscape"),
		"top":         number("Top margin in millimetres (0 to 100). Default 25.4."),
		"right":       number("Right margin in millimetres."),
		"bottom":      number("Bottom margin in millimetres."),
		"left":        number("Left margin in millimetres."),
		"header":      str("Text at the top of every page; {page}, {pages} and {title} are filled in. Empty for none."),
		"headerAlign": enum("", "left", "center", "right"),
		"footer":      str("Text at the foot of every page, as header."),
		"footerAlign": enum("", "left", "center", "right"),
	})
	return []*apiOp{
		{Method: "POST", Path: "/api/v1/documents", ID: "create_document", Tag: "Documents", Summary: "Create a document, spreadsheet or presentation", Write: true,
			Desc: "Optionally with first content: text for a document (markdown by default), CSV for a spreadsheet, slide operations for a presentation (as edit_slides). Makes a new one every time; to bring one up to date, use write_document.",
			Body: object(js{
				"kind":    enum("", "doc", "sheet", "slides"),
				"title":   str(""),
				"folder":  str("Folder to file it in; absent for your top level."),
				"content": str("A document's text, or a spreadsheet's first sheet as CSV."),
				"format":  enum("How a document's content is written. Default markdown.", "markdown", "html", "text"),
				"slides":  array(slideOp, "A presentation's first slides."),
			}, "kind"),
			Result: ref("Doc"), H: s.handleDocumentCreate},
		{Method: "POST", Path: "/api/v1/documents/import", ID: "import_document", Tag: "Documents", Summary: "Import a file as a new document", Write: true,
			Desc: "Word (.docx), OpenDocument (.odt), Markdown, HTML or text become a document; Excel (.xlsx) or CSV a spreadsheet; PowerPoint (.pptx) a presentation. The request body is the file, or JSON {\"fileId\"} for one in Files or {\"blobId\"} for a mail attachment. " +
				"`skipped` in the answer lists what the file holds that has no place here and was left out.",
			Params: []apiParam{query("name", str("The file's name; its extension decides the kind. Default, for a file in Files, its own.")), query("folder", str("Folder to file it in."))},
			Raw:    "The file's bytes, or JSON {\"fileId\": \"...\"} or {\"blobId\": \"...\", \"group\": \"...\"}.", Result: js{"allOf": []any{ref("Doc"), object(js{"skipped": array(str(""), "What was left out, in words."), "links": array(linkSchema, "For an Excel file with cells that read other files: what each now reads. Those files' spreadsheets are found by name; a link whose problem is unconnected keeps its last values and connects by itself when a spreadsheet of that name is made.")})}}, H: s.handleImport},
		{Method: "POST", Path: "/api/v1/documents/{id}/copy", ID: "copy_document", Tag: "Documents", Summary: "Make a copy of a document, spreadsheet or presentation", Write: true,
			Desc:   "A new one of your own with everything in it, comments included; later changes to either do not reach the other. It is shared with no one and has no version history.",
			Params: []apiParam{id},
			Body:   object(js{"title": str("Default \"Copy of\" and its title."), "folder": str("Folder to file it in; absent for your top level.")}),
			Result: ref("Doc"), H: s.handleDocumentCopy},
		{Method: "GET", Path: "/api/v1/documents/{id}/export", ID: "export_document", Tag: "Documents", Summary: "Download a document as a file",
			Desc:   "Documents: docx, odt, md, html or txt. Spreadsheets: xlsx or csv (one sheet). Presentations: pptx.",
			Params: []apiParam{id, query("format", enum("File format.", "docx", "odt", "md", "html", "txt", "xlsx", "csv", "pptx")), query("sheet", str("For csv: the sheet's name or 0-based index."))},
			File:   true, H: s.handleExport},
		{Method: "GET", Path: "/api/v1/documents/{id}/text", ID: "read_document", Tag: "Document content", Summary: "Read a text document",
			Desc:   "As it would read with every suggested change accepted, without comment markings, with its word and character counts. In html, formatting is as write_document takes it.",
			Params: []apiParam{id, query("format", enum("Default markdown.", "markdown", "html", "text"))},
			Result: object(js{"format": str(""), "content": str(""), "words": integer(""), "characters": integer(""), "charactersNoSpaces": integer("")}, "content"), H: s.handleReadText},
		{Method: "PUT", Path: "/api/v1/documents/{id}/text", ID: "write_document", Tag: "Document content", Summary: "Write a text document", Write: true,
			Desc: "Replace the whole text, or add to the start or end. Merges with anyone editing at the same time: paragraphs that do not change are kept as they are, with their comments. " +
				"In html: fonts, sizes, colours and highlight as <span style=\"font-family: Georgia; font-size: 14pt; color: #c0392b\"> and <mark data-color=\"#fff3a3\">; " +
				"line spacing and indents as <p style=\"line-height: 1.5\" data-indent=\"1\">; alignment as text-align; a page break as <div data-page-break></div>; " +
				"a table of contents, kept up to date from the headings, as <nav data-toc></nav>; a footnote as <sup data-footnote=\"The note's text.\"></sup> where its number goes; " +
				"pictures as <img src> with width (\"50%\" or pixels), data-wrap (break, left or right: text flows round it) and data-align (left, center, right), or data-inline to sit in a line of text.",
			Params: []apiParam{id},
			Body: object(js{
				"content": str(""),
				"format":  enum("Default markdown.", "markdown", "html", "text"),
				"mode":    enum("Default replace.", "replace", "append", "prepend"),
			}, "content"),
			Result: okResult, H: s.handleWriteText},
		{Method: "POST", Path: "/api/v1/documents/{id}/replace", ID: "find_replace", Tag: "Document content", Summary: "Find and replace text", Write: true,
			Desc:   "Replaces every match, keeping the formatting of the text it replaces. Matches are found within paragraphs, across changes of formatting, and not in text suggested for removal.",
			Params: []apiParam{id},
			Body: object(js{
				"find":      str("Text to find."),
				"replace":   str("Text to put instead; empty removes the matches."),
				"matchCase": boolean("Only where capitals match. Default false."),
				"wholeWord": boolean("Only whole words. Default false."),
			}, "find", "replace"),
			Result: object(js{"replaced": integer("How many matches were replaced.")}), H: s.handleReplace},
		{Method: "GET", Path: "/api/v1/documents/{id}/page", ID: "read_page_setup", Tag: "Document content", Summary: "Read a document's page setup",
			Desc: "Paper, orientation, margins (millimetres), and the header and footer.", Params: []apiParam{id}, Result: pageSchema, H: s.handleReadPage},
		{Method: "PATCH", Path: "/api/v1/documents/{id}/page", ID: "update_page_setup", Tag: "Document content", Summary: "Change a document's page setup", Write: true,
			Desc:   "Send only what changes. Header and footer text may hold {page}, {pages} and {title}.",
			Params: []apiParam{id}, Body: pageSchema, Result: pageSchema, H: s.handleWritePage},
		{Method: "GET", Path: "/api/v1/documents/{id}/comments", ID: "list_comments", Tag: "Document content", Summary: "List a document's comments",
			Params: []apiParam{id}, Result: object(js{"items": array(commentSchema, "")}), H: s.handleComments},
		{Method: "POST", Path: "/api/v1/documents/{id}/comments", ID: "add_comment", Tag: "Document content", Summary: "Comment on a passage", Write: true,
			Desc:   "Anchors a new comment thread to a passage, found by its exact text.",
			Params: []apiParam{id},
			Body:   object(js{"quote": str("Exact text in the document the comment is about."), "occurrence": integer("Which occurrence of the quote, from 1 (default)."), "text": str("The comment.")}, "quote", "text"),
			Result: commentSchema, H: s.handleCommentAdd},
		{Method: "POST", Path: "/api/v1/documents/{id}/comments/{thread}/replies", ID: "reply_to_comment", Tag: "Document content", Summary: "Reply to a comment", Write: true,
			Desc: "A reply reopens a resolved thread.", Params: []apiParam{id, thread}, Body: object(js{"text": str("")}, "text"), Result: okResult, H: s.handleCommentReply},
		{Method: "PATCH", Path: "/api/v1/documents/{id}/comments/{thread}", ID: "resolve_comment", Tag: "Document content", Summary: "Resolve or reopen a comment thread", Write: true,
			Params: []apiParam{id, thread}, Body: object(js{"resolved": boolean("")}, "resolved"), Result: okResult, H: s.handleCommentResolve},
		{Method: "GET", Path: "/api/v1/documents/{id}/cells", ID: "read_cells", Tag: "Spreadsheet content", Summary: "Read a spreadsheet's cells",
			Desc:   "Values as shown, and what was typed (formulas), for one sheet's range; also the list of sheets.",
			Params: []apiParam{id, query("sheet", str("Sheet name or 0-based index; default the first.")), query("range", str("A1 notation like A1:D20; default everything used."))},
			Result: object(js{
				"sheets":   array(object(js{"name": str(""), "index": integer(""), "rows": integer(""), "cols": integer("")}), ""),
				"sheet":    str(""),
				"range":    str(""),
				"values":   array(array(str(""), ""), "Rows of formatted values."),
				"formulas": array(array(str(""), ""), "Rows of cell contents as typed."),
				"csv":      str("The range as CSV."),
			}), H: s.handleReadCells},
		{Method: "PUT", Path: "/api/v1/documents/{id}/cells", ID: "write_cells", Tag: "Spreadsheet content", Summary: "Write cells", Write: true,
			Desc: "Write a block of values starting at a cell (text starting with = is a formula; null leaves a cell as it is), or paste CSV, or clear a range. Recalculates as typing would, and merges with anyone editing. " +
				"A formula reads a cell of another spreadsheet that you can open as ='[Rates]Jan'!C9: its title (or id) in brackets, then the sheet. It then follows that spreadsheet by itself, for everyone who opens this one, as long as you can open the other. `links` in the answer lists those that could not be read, and why.",
			Params: []apiParam{id},
			Body: object(js{
				"sheet":  str("Sheet name or 0-based index; default the first."),
				"start":  str("Top-left cell, like B2. Default A1."),
				"values": array(array(js{"type": []string{"string", "number", "boolean", "null"}}, ""), "Rows of values."),
				"csv":    str("Or CSV to paste at start."),
				"clear":  str("Or a range to empty, like A1:C9."),
			}),
			Result: linkedResult, H: s.handleWriteCells},
		{Method: "POST", Path: "/api/v1/documents/{id}/sheets", ID: "add_sheet", Tag: "Spreadsheet content", Summary: "Add a sheet", Write: true,
			Params: []apiParam{id}, Body: object(js{"name": str("")}, "name"), Result: okResult, H: s.handleAddSheet},
		{Method: "POST", Path: "/api/v1/documents/{id}/sheets/copy", ID: "copy_sheet", Tag: "Spreadsheet content", Summary: "Copy a sheet, to another spreadsheet or within this one", Write: true,
			Desc: "Copies the sheet whole: values, formulas, formatting, sizes, filters, rules, notes, pictures and charts. Formulas that read another sheet work once the other spreadsheet has a sheet of that name, so copy those too. " +
				"`skipped` in the answer lists what could not come along.",
			Params: []apiParam{id},
			Body: object(js{
				"sheet": js{"type": []string{"string", "integer"}, "description": "The sheet's name or 0-based index; default the first."},
				"to":    str("Id of the spreadsheet to copy it to, which you can edit; it goes at the end. Default this one, just after the original."),
				"name":  str("What to call the copy; default its own name, numbered if that is taken."),
			}),
			Result: object(js{"name": str("The new sheet's name."), "skipped": array(str(""), "")}), H: s.handleCopySheet},
		{Method: "GET", Path: "/api/v1/documents/{id}/sheet-setup", ID: "get_sheet_setup", Tag: "Spreadsheet content", Summary: "Read a spreadsheet's filters, rules and pivot tables",
			Desc:   "Per visible sheet: frozen rows and columns, the filter and its criteria, filter views, conditional formatting rules (with their index for edit_sheet), data validation rules, notes, pictures, page settings and the pivot table the sheet holds, if any.",
			Params: []apiParam{id}, Result: object(js{"sheets": array(anyObject("{name, frozenRows, frozenColumns, filter, filterViews, conditionalFormats, validation, notes, pictures, page, pivotTable}"), ""),
				"linkedSpreadsheets": array(object(js{"title": str(""), "doc": str("Its id; empty when not connected."), "file": str("The file name it had in an Excel file."), "tabs": array(str(""), "Sheets read from it."), "problem": str(linkProblem)}), "Other spreadsheets that formulas here read.")}), H: s.handleSheetSetup},
		{Method: "POST", Path: "/api/v1/documents/{id}/links/refresh", ID: "refresh_links", Tag: "Spreadsheet content", Summary: "Bring values from linked spreadsheets up to date", Write: true,
			Desc:   "Formulas that read other spreadsheets follow them by themselves; this does it now and says how each link is.",
			Params: []apiParam{id},
			Body:   object(js{"all": boolean("Let this spreadsheet read, with your access, everything its formulas ask for, and connect links by name. Whoever can open it sees those values. Default false: only what has been let through before.")}),
			Result: object(js{"links": array(linkSchema, "")}), H: s.handleLinksRefresh},
		{Method: "POST", Path: "/api/v1/documents/{id}/sheet-ops", ID: "edit_sheet", Tag: "Spreadsheet content", Summary: "Format, sort, filter and summarise a spreadsheet", Write: true,
			Desc: "Applies operations in order, as one change that merges with anyone editing: formatting (font, size, colours, alignment, wrapping, borders, number format), merging, freezing, row and column sizes, links to other spreadsheets, inserting and deleting rows and columns, sheets, sorting, filters and filter views, conditional formatting, data validation (dropdowns, checkboxes, number and text rules, help text), notes, pictures, page setup, pivot tables, and find and replace. " +
				"Ranges are A1 notation (\"B2:D9\", \"Sheet2!A1:C5\", \"A:C\", \"2:5\"); columns are letters. Answers with one result per op (a new id, a count, or null).",
			Params: []apiParam{id},
			Body:   object(js{"sheet": str("Default sheet for every op: name or 0-based index; default the first."), "ops": array(sheetOp, "")}, "ops"),
			Result: object(js{"ok": boolean(""), "results": array(anyObject("Per op: null, {id}, {moved}, {replaced}, {cells} or {id, sheet}."), ""), "links": array(linkSchema, "Links that could not be read, if any.")}), H: s.handleEditSheet},
		{Method: "GET", Path: "/api/v1/documents/{id}/slides", ID: "read_slides", Tag: "Presentation content", Summary: "Read a presentation",
			Desc:   "Every slide in order with its layout, notes and elements (text boxes with their text, pictures, lines), and the theme.",
			Params: []apiParam{id}, Result: anyObject("{theme, slides:[{id, position, layout, notes, elements:[{id, type, role, text, html, x, y, w, h, ...}]}]}"), H: s.handleReadSlides},
		{Method: "POST", Path: "/api/v1/documents/{id}/slides", ID: "edit_slides", Tag: "Presentation content", Summary: "Change a presentation", Write: true,
			Desc:   "Applies operations in order, as one change: add a slide with a title, body and notes; replace a text box's text; change notes; move or delete a slide; switch the theme. Merges with anyone editing.",
			Params: []apiParam{id}, Body: object(js{"ops": array(slideOp, "")}, "ops"), Result: okResult, H: s.handleEditSlides},
		{Method: "GET", Path: "/api/v1/documents/{id}/versions/{version}/content", ID: "read_version", Tag: "Documents", Summary: "Read a past version",
			Desc:   "A document's text (markdown), a spreadsheet's cells or a presentation's slides as they were.",
			Params: []apiParam{id, pathParam("version", "Version id."), query("sheet", str("For a spreadsheet: sheet name or index.")), query("range", str("For a spreadsheet: A1 range."))},
			Result: anyObject("As read_document, read_cells or read_slides."), H: s.handleReadVersion},
		{Method: "POST", Path: "/api/v1/documents/{id}/versions/{version}/restore", ID: "restore_version", Tag: "Documents", Summary: "Restore a past version", Write: true,
			Desc:   "Makes the document as it was. What was there first is saved as a version, so a restore can be undone by restoring that.",
			Params: []apiParam{id, pathParam("version", "Version id.")}, Result: okResult, H: s.handleRestore},
	}
}

func (s *Server) handleDocumentCreate(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Kind, Title, Folder, Content, Format string
		Slides                               []json.RawMessage
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if !docKinds[in.Kind] {
		fail(w, 400, "kind is doc, sheet or slides.")
		return
	}
	var snap []byte
	var text, update string
	empty := engineState{Updates: []string{}}
	author := map[string]string{"id": u.ID, "name": u.Name}
	switch {
	case in.Kind == "doc" && in.Content != "":
		h, err := s.toHTML(r.Context(), in.Format, in.Content)
		if err != nil {
			fail(w, 422, err.Error())
			return
		}
		var res engineWrite
		if !s.content(w, r, u, "doc.write", map[string]any{"state": empty, "html": h, "mode": "replace", "author": author}, &res) {
			return
		}
		update, text = res.Update, res.Text
	case in.Kind == "sheet" && in.Content != "":
		var res struct{ Snapshot, Text string }
		if !s.content(w, r, u, "sheet.fromCsv", map[string]any{"csv": in.Content, "name": in.Title}, &res) {
			return
		}
		snap, _ = base64.StdEncoding.DecodeString(res.Snapshot)
		text = res.Text
	case in.Kind == "slides" && len(in.Slides) > 0:
		var res engineWrite
		if !s.content(w, r, u, "slides.write", map[string]any{"state": empty, "ops": in.Slides, "author": author}, &res) {
			return
		}
		update, text = res.Update, res.Text
	}
	d, code, msg := s.createDoc(u, "", in.Kind, in.Title, in.Folder, snap)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if update != "" || text != "" {
		s.writeUpdate(u, d.ID, update, &text, 0)
	}
	s.handleDocCreated(w, r, u, d.ID)
}

func (s *Server) handleDocCreated(w http.ResponseWriter, r *http.Request, u *User, id string) {
	if d := s.docFor(r, u, id); d != nil {
		ok(w, d)
		return
	}
	fail(w, 500, "storage error")
}

const maxImport = 40 << 20

// importSource is the file to import: the request's body, a file in Files
// or a mail attachment. It answers the request itself when there is none.
func (s *Server) importSource(w http.ResponseWriter, r *http.Request, u *User) (name string, body []byte, found bool) {
	name = r.URL.Query().Get("name")
	var from io.Reader = r.Body
	if mt, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); strings.TrimSpace(mt) == "application/json" {
		var in struct{ FileID, BlobID, Group string }
		if readJSON(r, &in) != nil || (in.FileID == "") == (in.BlobID == "") {
			fail(w, 400, "Send the file's bytes, or one of fileId and blobId.")
			return "", nil, false
		}
		if in.FileID != "" {
			role, n, trashed := s.nodeRole(u, in.FileID)
			if n == nil || role == "" || trashed || n.Kind != "file" {
				fail(w, 404, "That file doesn't exist.")
				return "", nil, false
			}
			f, err := os.Open(s.filePath(n.ID))
			if err != nil {
				fail(w, 404, "That file doesn't exist.")
				return "", nil, false
			}
			defer f.Close()
			if from = f; name == "" {
				name = n.Name
			}
		} else {
			if !u.MailReady || s.cfg.MailURL == "" {
				fail(w, 503, "Your mailbox is being set up.")
				return "", nil, false
			}
			if name == "" {
				fail(w, 400, "Give the attachment's name too.")
				return "", nil, false
			}
			r.URL.RawQuery = url.Values{"name": {name}, "folder": {r.URL.Query().Get("folder")}, "group": {in.Group}}.Encode()
			acct, code, msg := s.mailAccount(r, u)
			if code != 0 {
				fail(w, code, msg)
				return "", nil, false
			}
			res, err := s.mailBlob(r.Context(), u, acct, in.BlobID)
			if err != nil {
				fail(w, 502, "The mail service is not responding.")
				return "", nil, false
			}
			defer res.Body.Close()
			if res.StatusCode != 200 {
				fail(w, 404, "That attachment is no longer available.")
				return "", nil, false
			}
			from = res.Body
		}
	}
	body, err := io.ReadAll(io.LimitReader(from, maxImport+1))
	switch {
	case err != nil:
		fail(w, 400, "The file could not be read to its end.")
	case len(body) > maxImport:
		fail(w, 413, "That file is too large (40 MB limit).")
	default:
		return cleanName(name), body, true
	}
	return "", nil, false
}

func (s *Server) handleImport(w http.ResponseWriter, r *http.Request, u *User) {
	name, body, found := s.importSource(w, r, u)
	if !found {
		return
	}
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(name), "."))
	title := strings.TrimSuffix(name, filepath.Ext(name))
	var err error
	if !s.lim.allow("convert:"+u.ID, 30, time.Minute) {
		fail(w, 429, "Too many conversions. Try again in a minute.")
		return
	}
	author := map[string]string{"id": u.ID, "name": u.Name}
	kind, text, update := "doc", "", ""
	var snap []byte
	linked := false
	skipped := []string{}
	switch ext {
	case "docx", "odt", "md", "markdown", "html", "htm", "txt":
		var h string
		switch ext {
		case "docx", "odt":
			out, err := s.pandoc(r.Context(), ext, "html", body)
			if err != nil {
				fail(w, 422, "That file couldn't be read: "+err.Error())
				return
			}
			h = string(out)
		case "md", "markdown":
			h, err = s.toHTML(r.Context(), "markdown", string(body))
		case "txt":
			h = textHTML(string(body))
		default:
			h = string(body)
		}
		if err != nil {
			fail(w, 422, err.Error())
			return
		}
		var res engineWrite
		if !s.content(w, r, u, "doc.write", map[string]any{"state": engineState{Updates: []string{}}, "html": h, "mode": "replace", "author": author}, &res) {
			return
		}
		update, text = res.Update, res.Text
	case "xlsx", "csv", "pptx":
		var res struct {
			Snapshot, Text string
			Skipped        []string
			Linked         bool
		}
		op, args := "sheet.fromXlsx", map[string]any{"xlsx": base64.StdEncoding.EncodeToString(body), "name": title}
		kind = "sheet"
		if ext == "csv" {
			op, args = "sheet.fromCsv", map[string]any{"csv": string(body), "name": title}
		} else if ext == "pptx" {
			op, args, kind = "slides.fromPptx", map[string]any{"pptx": base64.StdEncoding.EncodeToString(body)}, "slides"
		}
		if !s.content(w, r, u, op, args, &res) {
			return
		}
		snap, _ = base64.StdEncoding.DecodeString(res.Snapshot)
		text = res.Text
		skipped = append(skipped, res.Skipped...)
		linked = res.Linked
	default:
		fail(w, 415, "Import .docx, .odt, .md, .html, .txt, .xlsx, .csv or .pptx files.")
		return
	}
	d, code, msg := s.createDoc(u, "", kind, title, r.URL.Query().Get("folder"), snap)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	s.writeUpdate(u, d.ID, update, &text, 0)
	links := []sheetLink{}
	if linked {
		// The file's cells that read other files read the spreadsheets made
		// from those, as far as the caller has them.
		if got, err := s.refreshLinks(r.Context(), u, d.ID, linkGrant{All: true}); err == nil {
			links = got
		}
	}
	made := s.docFor(r, u, d.ID)
	if made == nil {
		fail(w, 500, "storage error")
		return
	}
	ok(w, struct {
		*docOut
		Skipped []string    `json:"skipped"`
		Links   []sheetLink `json:"links"`
	}{made, skipped, links})
}

// handleDocumentCopy makes a new document of the caller's with everything an
// existing one holds.
func (s *Server) handleDocumentCopy(w http.ResponseWriter, r *http.Request, u *User) {
	kind, allowed := s.contentDoc(w, r, u, "", "read")
	if !allowed {
		return
	}
	var in struct{ Title, Folder string }
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	id := r.PathValue("id")
	st, found := s.stateOf(w, id)
	if !found {
		return
	}
	var snap []byte
	linked := false
	if st.Base != "" || len(st.Updates) > 0 {
		op := "doc.fold"
		if kind == "sheet" {
			op = "sheet.fold"
		}
		var res struct {
			Snapshot string
			Linked   bool
		}
		if !s.content(w, r, u, op, map[string]any{"state": st}, &res) {
			return
		}
		snap, _ = base64.StdEncoding.DecodeString(res.Snapshot)
		linked = res.Linked
	}
	if strings.TrimSpace(in.Title) == "" {
		var title string
		s.r.QueryRow(`SELECT title FROM docs WHERE id = ?`, id).Scan(&title)
		if title == "" {
			title = "Untitled"
		}
		in.Title = "Copy of " + title
	}
	d, code, msg := s.createDoc(u, "", kind, in.Title, in.Folder, snap)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	// It is found by the same words as the original.
	var words string
	s.r.QueryRow(`SELECT coalesce(group_concat(body, char(10)), '') FROM doc_text WHERE doc_id = ?`, id).Scan(&words)
	s.writeUpdate(u, d.ID, "", &words, 0)
	if linked {
		s.keepReads(u, id, d.ID)
		s.refreshLinks(r.Context(), u, d.ID, linkGrant{})
	}
	ok(w, s.docFor(r, u, d.ID))
}

// readText returns a text document in a format; inline puts pictures inside
// (for files that leave the suite).
func (s *Server) readText(w http.ResponseWriter, r *http.Request, u *User, st engineState, format string, inline bool) (string, bool) {
	text, _, done := s.readTextCounted(w, r, u, st, format, inline)
	return text, done
}

// textCounts is Tools > Word count, for the document as it reads.
type textCounts struct {
	Words              int `json:"words"`
	Characters         int `json:"characters"`
	CharactersNoSpaces int `json:"charactersNoSpaces"`
}

func (s *Server) readTextCounted(w http.ResponseWriter, r *http.Request, u *User, st engineState, format string, inline bool) (string, textCounts, bool) {
	args := map[string]any{"state": st}
	if format == "" || format == "markdown" {
		// Footnotes and the contents written out as Markdown has them.
		args["export"] = map[string]any{"target": "markdown"}
	}
	var res struct {
		HTML, Text string
		textCounts
	}
	if !s.content(w, r, u, "doc.read", args, &res) {
		return "", res.textCounts, false
	}
	switch format {
	case "text":
		return res.Text, res.textCounts, true
	case "html":
		return s.pictures(r, u, res.HTML, inline), res.textCounts, true
	case "", "markdown":
		out, err := s.pandoc(r.Context(), "html", "md", []byte(s.pictures(r, u, res.HTML, false)))
		if err != nil {
			log.Printf("export: %v", err)
			fail(w, 500, "That document couldn't be converted.")
			return "", res.textCounts, false
		}
		return string(out), res.textCounts, true
	}
	fail(w, 400, "format is markdown, html or text.")
	return "", res.textCounts, false
}

func (s *Server) handleReadText(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "doc", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	format := r.URL.Query().Get("format")
	if text, n, done := s.readTextCounted(w, r, u, st, format, false); done {
		if format == "" {
			format = "markdown"
		}
		ok(w, map[string]any{"format": format, "content": text, "words": n.Words, "characters": n.Characters, "charactersNoSpaces": n.CharactersNoSpaces})
	}
}

func (s *Server) handleReadPage(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "doc", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	var res struct {
		Page json.RawMessage `json:"page"`
	}
	if s.content(w, r, u, "doc.page", map[string]any{"state": st}, &res) {
		ok(w, res.Page)
	}
}

func (s *Server) handleWritePage(w http.ResponseWriter, r *http.Request, u *User) {
	var in map[string]any
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "edit"); !allowed {
		return
	}
	id := r.PathValue("id")
	st, at, found := s.stateAt(w, id)
	if !found {
		return
	}
	var res struct {
		Update string          `json:"update"`
		Page   json.RawMessage `json:"page"`
	}
	if !s.content(w, r, u, "doc.setPage", map[string]any{"state": st, "page": in}, &res) {
		return
	}
	s.writeUpdate(u, id, res.Update, nil, at)
	ok(w, res.Page)
}

func (s *Server) handleReplace(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Find, Replace        string
		MatchCase, WholeWord bool
	}
	if readJSON(r, &in) != nil || in.Find == "" {
		fail(w, 400, "Say what to find (find) and what to put instead (replace).")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "edit"); !allowed {
		return
	}
	id := r.PathValue("id")
	st, at, found := s.stateAt(w, id)
	if !found {
		return
	}
	var res struct {
		engineWrite
		Replaced int `json:"replaced"`
	}
	if !s.content(w, r, u, "doc.replace", map[string]any{"state": st, "find": in.Find, "replace": in.Replace, "matchCase": in.MatchCase, "wholeWord": in.WholeWord,
		"author": map[string]string{"id": u.ID, "name": u.Name}}, &res) {
		return
	}
	if res.Replaced > 0 {
		s.writeUpdate(u, id, res.Update, &res.Text, at)
	}
	ok(w, map[string]int{"replaced": res.Replaced})
}

func (s *Server) handleWriteText(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Content, Format, Mode string }
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if in.Mode == "" {
		in.Mode = "replace"
	}
	if in.Mode != "replace" && in.Mode != "append" && in.Mode != "prepend" {
		fail(w, 400, "mode is replace, append or prepend.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "edit"); !allowed {
		return
	}
	h, err := s.toHTML(r.Context(), in.Format, in.Content)
	if err != nil {
		fail(w, 422, err.Error())
		return
	}
	s.edit(w, r, u, "doc.write", map[string]any{"html": h, "mode": in.Mode})
}

// edit runs a change through the engine against the current state and
// stores the update it produces. If a spreadsheet moved on while the engine
// worked, the change is made again on the newer state.
func (s *Server) edit(w http.ResponseWriter, r *http.Request, u *User, op string, args map[string]any) {
	id := r.PathValue("id")
	args["author"] = map[string]string{"id": u.ID, "name": u.Name}
	for range writeTries {
		st, at, found := s.stateAt(w, id)
		if !found {
			return
		}
		args["state"] = st
		var res engineWrite
		if !s.content(w, r, u, op, args, &res) {
			return
		}
		if s.writeUpdate(u, id, res.Update, &res.Text, at) {
			ok(w, s.withLinks(r, u, id, res.Reads, res.Reads, map[string]any{"ok": true}))
			return
		}
	}
	busy(w)
}

func (s *Server) handleComments(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "doc", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	var res struct {
		Threads []json.RawMessage `json:"threads"`
	}
	if s.content(w, r, u, "doc.comments", map[string]any{"state": st}, &res) {
		if res.Threads == nil {
			res.Threads = []json.RawMessage{}
		}
		ok(w, map[string]any{"items": res.Threads})
	}
}

func (s *Server) handleCommentAdd(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Quote, Text string
		Occurrence  int
	}
	if readJSON(r, &in) != nil || strings.TrimSpace(in.Quote) == "" || strings.TrimSpace(in.Text) == "" {
		fail(w, 400, "Say which text the comment is about (quote) and what it says (text).")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "comment"); !allowed {
		return
	}
	id := r.PathValue("id")
	st, at, found := s.stateAt(w, id)
	if !found {
		return
	}
	var res struct {
		Update string          `json:"update"`
		Thread json.RawMessage `json:"thread"`
	}
	if !s.content(w, r, u, "doc.comment", map[string]any{"state": st, "quote": in.Quote, "occurrence": max(1, in.Occurrence), "text": in.Text,
		"author": map[string]string{"id": u.ID, "name": u.Name}}, &res) {
		return
	}
	s.writeUpdate(u, id, res.Update, nil, at)
	ok(w, res.Thread)
}

func (s *Server) handleCommentReply(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Text string }
	if readJSON(r, &in) != nil || strings.TrimSpace(in.Text) == "" {
		fail(w, 400, "Write the reply in text.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "comment"); allowed {
		s.commentEdit(w, r, u, "doc.reply", map[string]any{"thread": r.PathValue("thread"), "text": in.Text})
	}
}

func (s *Server) handleCommentResolve(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Resolved *bool }
	if readJSON(r, &in) != nil || in.Resolved == nil {
		fail(w, 400, "Say resolved: true or false.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "doc", "comment"); allowed {
		s.commentEdit(w, r, u, "doc.resolve", map[string]any{"thread": r.PathValue("thread"), "resolved": *in.Resolved})
	}
}

// commentEdit is edit without touching the search index: comments live
// beside the text, not in it.
func (s *Server) commentEdit(w http.ResponseWriter, r *http.Request, u *User, op string, args map[string]any) {
	id := r.PathValue("id")
	st, at, found := s.stateAt(w, id)
	if !found {
		return
	}
	args["state"] = st
	args["author"] = map[string]string{"id": u.ID, "name": u.Name}
	var res engineWrite
	if !s.content(w, r, u, op, args, &res) {
		return
	}
	s.writeUpdate(u, id, res.Update, nil, at)
	ok(w, map[string]bool{"ok": true})
}

func cellsArgs(r *http.Request, st engineState) map[string]any {
	args := map[string]any{"state": st}
	q := r.URL.Query()
	if v := q.Get("sheet"); v != "" {
		args["sheet"] = sheetRef(v)
	}
	if v := q.Get("range"); v != "" {
		args["range"] = v
	}
	return args
}

// sheetRef passes a sheet given by number as a number.
func sheetRef(v string) any {
	if n, err := json.Number(v).Int64(); err == nil {
		return n
	}
	return v
}

func (s *Server) handleReadCells(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "sheet", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	var res json.RawMessage
	if s.content(w, r, u, "sheet.read", cellsArgs(r, st), &res) {
		ok(w, res)
	}
}

func (s *Server) handleWriteCells(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Sheet             json.RawMessage
		Start, CSV, Clear string
		Values            [][]any
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if boolCount(in.Values != nil, in.CSV != "", in.Clear != "") != 1 {
		fail(w, 400, "Send exactly one of values, csv or clear.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "sheet", "edit"); !allowed {
		return
	}
	args := map[string]any{"start": in.Start}
	if in.Start == "" {
		args["start"] = "A1"
	}
	if len(in.Sheet) > 0 {
		args["sheet"] = in.Sheet
	}
	switch {
	case in.Values != nil:
		args["values"] = in.Values
	case in.CSV != "":
		args["csv"] = in.CSV
	default:
		args["clear"] = in.Clear
	}
	s.edit(w, r, u, "sheet.write", args)
}

func boolCount(bs ...bool) int {
	n := 0
	for _, b := range bs {
		if b {
			n++
		}
	}
	return n
}

func (s *Server) handleAddSheet(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Name string }
	if readJSON(r, &in) != nil || strings.TrimSpace(in.Name) == "" {
		fail(w, 400, "Give the sheet a name.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "sheet", "edit"); allowed {
		s.edit(w, r, u, "sheet.addSheet", map[string]any{"name": strings.TrimSpace(in.Name)})
	}
}

func (s *Server) handleSheetSetup(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "sheet", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	var res json.RawMessage
	if s.content(w, r, u, "sheet.setup", map[string]any{"state": st}, &res) {
		ok(w, res)
	}
}

// handleEditSheet applies a list of spreadsheet operations as one edit and
// answers with what each returned (new ids, counts).
func (s *Server) handleEditSheet(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Sheet json.RawMessage
		Ops   []json.RawMessage
	}
	if readJSON(r, &in) != nil || len(in.Ops) == 0 {
		fail(w, 400, "Send the changes as ops.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "sheet", "edit"); !allowed {
		return
	}
	id := r.PathValue("id")
	args := map[string]any{"ops": in.Ops, "author": map[string]string{"id": u.ID, "name": u.Name}}
	if len(in.Sheet) > 0 {
		args["sheet"] = in.Sheet
	}
	for range writeTries {
		st, at, found := s.stateAt(w, id)
		if !found {
			return
		}
		args["state"] = st
		var res struct {
			engineWrite
			Results []json.RawMessage `json:"results"`
		}
		if !s.content(w, r, u, "sheet.ops", args, &res) {
			return
		}
		if s.writeUpdate(u, id, res.Update, &res.Text, at) {
			ok(w, s.withLinks(r, u, id, res.Reads, res.Reads, map[string]any{"ok": true, "results": res.Results}))
			return
		}
	}
	busy(w)
}

// handleCopySheet copies one sheet to the end of another spreadsheet, or of
// its own.
func (s *Server) handleCopySheet(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Sheet    json.RawMessage
		To, Name string
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	id := r.PathValue("id")
	if _, allowed := s.contentDoc(w, r, u, "sheet", "read"); !allowed {
		return
	}
	args := map[string]any{"name": in.Name}
	if len(in.Sheet) > 0 {
		args["sheet"] = in.Sheet
	}
	if in.To == "" {
		in.To = id
	}
	if in.To != id {
		from, found := s.stateOf(w, id)
		if !found {
			return
		}
		args["from"] = from
	}
	r.SetPathValue("id", in.To)
	if _, allowed := s.contentDoc(w, r, u, "sheet", "edit"); !allowed {
		return
	}
	for range writeTries {
		st, at, found := s.stateAt(w, in.To)
		if !found {
			return
		}
		args["state"] = st
		var res struct {
			engineWrite
			Name    string   `json:"name"`
			Skipped []string `json:"skipped"`
		}
		if !s.content(w, r, u, "sheet.copySheet", args, &res) {
			return
		}
		if s.writeUpdate(u, in.To, res.Update, &res.Text, at) {
			s.keepReads(u, id, in.To)
			ok(w, s.withLinks(r, u, in.To, res.Reads, nil, map[string]any{"name": res.Name, "skipped": res.Skipped}))
			return
		}
	}
	busy(w)
}

func (s *Server) handleReadSlides(w http.ResponseWriter, r *http.Request, u *User) {
	if _, allowed := s.contentDoc(w, r, u, "slides", "read"); !allowed {
		return
	}
	st, found := s.stateOf(w, r.PathValue("id"))
	if !found {
		return
	}
	var res json.RawMessage
	if s.content(w, r, u, "slides.read", map[string]any{"state": st}, &res) {
		ok(w, res)
	}
}

func (s *Server) handleEditSlides(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Ops []json.RawMessage }
	if readJSON(r, &in) != nil || len(in.Ops) == 0 {
		fail(w, 400, "Send the changes as ops.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "slides", "edit"); allowed {
		s.edit(w, r, u, "slides.write", map[string]any{"ops": in.Ops})
	}
}

var exportTypes = map[string]string{
	"docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"odt":  "application/vnd.oasis.opendocument.text",
	"md":   "text/markdown; charset=utf-8",
	"html": "text/html; charset=utf-8",
	"txt":  "text/plain; charset=utf-8",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"csv":  "text/csv; charset=utf-8",
	"pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

var exportKinds = map[string]string{"docx": "doc", "odt": "doc", "md": "doc", "html": "doc", "txt": "doc", "xlsx": "sheet", "csv": "sheet", "pptx": "slides"}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request, u *User) {
	format := r.URL.Query().Get("format")
	kind, known := exportKinds[format]
	if !known {
		fail(w, 400, "format is docx, odt, md, html or txt for documents, xlsx or csv for spreadsheets, pptx for presentations.")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, kind, "read"); !allowed {
		return
	}
	id := r.PathValue("id")
	st, found := s.stateOf(w, id)
	if !found {
		return
	}
	var title string
	s.r.QueryRow(`SELECT title FROM docs WHERE id = ?`, id).Scan(&title)
	if title == "" {
		title = "Untitled"
	}
	var out []byte
	switch format {
	case "docx", "odt", "html":
		// The file's own form: footnotes numbered, the contents filled in,
		// formatting named as styles and the page setup in a <meta>.
		var res struct{ HTML string }
		target := "word"
		if format == "html" {
			target = "html"
		}
		if !s.content(w, r, u, "doc.read", map[string]any{"state": st, "export": map[string]any{"title": title, "target": target}}, &res) {
			return
		}
		h := s.pictures(r, u, res.HTML, true)
		if format == "html" {
			out = []byte(h)
			break
		}
		var err error
		if out, err = s.pandoc(r.Context(), "html", format, []byte(h)); err != nil {
			log.Printf("export: %v", err)
			fail(w, 500, "That document couldn't be converted.")
			return
		}
	case "md", "txt":
		text, done := s.readText(w, r, u, st, map[string]string{"md": "markdown", "txt": "text"}[format], false)
		if !done {
			return
		}
		out = []byte(text)
	case "xlsx", "pptx":
		var res map[string]string
		op, args := "sheet.xlsx", map[string]any{"state": st}
		if format == "pptx" {
			op, args = "slides.pptx", map[string]any{"state": st, "title": title}
		}
		if !s.content(w, r, u, op, args, &res) {
			return
		}
		out, _ = base64.StdEncoding.DecodeString(res[format])
	case "csv":
		var res struct{ CSV string }
		if !s.content(w, r, u, "sheet.read", cellsArgs(r, st), &res) {
			return
		}
		out = []byte(res.CSV)
	}
	w.Header().Set("Content-Type", exportTypes[format])
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(cleanName(title)+"."+format))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(out)
}

func (s *Server) handleReadVersion(w http.ResponseWriter, r *http.Request, u *User) {
	id, kind, allowed := s.versionAccess(w, r, u)
	if !allowed {
		return
	}
	frames, found := s.versionState(id, r.PathValue("version"))
	if !found {
		fail(w, 404, "That version no longer exists.")
		return
	}
	st, valid := framesState(frames)
	if !valid {
		fail(w, 500, "This version is damaged.")
		return
	}
	var res json.RawMessage
	switch kind {
	case "doc":
		if text, done := s.readText(w, r, u, st, "markdown", false); done {
			ok(w, map[string]string{"format": "markdown", "content": text})
		}
		return
	case "sheet":
		if !s.content(w, r, u, "sheet.read", cellsArgs(r, st), &res) {
			return
		}
	default:
		if !s.content(w, r, u, "slides.read", map[string]any{"state": st}, &res) {
			return
		}
	}
	ok(w, res)
}

// handleRestore restores a version: spreadsheets the way the app does it, on
// the server (handleVersionRestore); text documents as an edit that makes the
// text what it was, like the app's restore, after filing the present as a
// version so the restore itself can be undone.
func (s *Server) handleRestore(w http.ResponseWriter, r *http.Request, u *User) {
	id, kind, allowed := s.versionAccess(w, r, u)
	if !allowed {
		return
	}
	switch kind {
	case "sheet":
		s.handleVersionRestore(w, r, u)
		return
	case "slides":
		fail(w, 409, "Presentations have no version history yet.")
		return
	}
	frames, found := s.versionState(id, r.PathValue("version"))
	if !found {
		fail(w, 404, "That version no longer exists.")
		return
	}
	version, valid := framesState(frames)
	st, at, found := s.docState(id)
	if !valid || !found {
		fail(w, 500, "This version is damaged.")
		return
	}
	var res engineWrite
	if !s.content(w, r, u, "doc.restore", map[string]any{"state": st, "version": version, "author": map[string]string{"id": u.ID, "name": u.Name}}, &res) {
		return
	}
	rm := s.hub.room(id)
	rm.mu.Lock()
	if rm.seq > rm.verSeq {
		s.takeVersion(rm, "", true)
	}
	rm.mu.Unlock()
	s.hub.release(rm)
	s.writeUpdate(u, id, res.Update, &res.Text, at)
	ok(w, map[string]bool{"ok": true})
}
