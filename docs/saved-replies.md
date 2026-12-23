[Postyard](../README.md) › [Docs](README.md) › **Saved replies**

# Saved replies

![The saved replies menu in a reply](screenshots/saved-replies.jpg)

A saved reply is a short answer your team gives often. Type `/` while writing
an email, pick one, and it goes in **at the cursor**, with the customer's name
filled in. What goes in is ordinary text: change it before you send.

An [email template](templates.md) is the other way round: it is the whole
email, with its own subject and HTML, and can be sent by the API, sequences
and campaigns. A saved reply is only used by a person, in a message they are
writing.

## Inserting one

- `/` opens the menu at the start of a line or after a space, so `1/2` and web
  addresses do not. Keep typing to filter by name, then by text. **↑ ↓**
  choose, **Enter** or **Tab** inserts, **Esc** closes the menu.
- The **Saved replies** button next to the attachment button opens the same
  list. Use it on a phone.
- One Undo takes the reply out again and puts the `/…` back.
- ⌘/Ctrl+Enter still sends while the menu is open.

This works in replies, new messages and the chat box, in every layout. The menu
lists the replies of the **From** inbox and those for everyone; without any,
`/` is just a slash.

## Writing one

Open **Templates → Saved replies**. A reply has a name (up to 100 characters), a
text (up to 10,000), and is for one inbox or for everyone. The text is plain:
line breaks are kept, there is no formatting.

| Written                   | Becomes                                       |
| ------------------------- | --------------------------------------------- |
| `{{first_name\|there}}`   | First word of the customer's name, or "there" |
| `{{name\|customer}}`      | The customer's name, or "customer"            |
| `{{email\|your address}}` | The customer's address, or "your address"     |
| `{{my_name}}`             | The name of the teammate who is writing       |

The word after `|` is the fallback, for a customer we have no name for. It is
required, except for `{{my_name}}`. Anything else in `{{ }}` is refused when
you save. These are not email template tags: sections and filters do not work
here.

The customer is whoever the message will really go to first: the Reply-To
address when the reply follows it, otherwise the sender. Variables are filled
in once, when the reply goes in; changing **To** afterwards changes nothing.

## Who can see and change them

| Reply         | Member of the inbox                                    | Other members | Admin      |
| ------------- | ------------------------------------------------------ | ------------- | ---------- |
| For one inbox | Read, change, delete, move to another of their inboxes | Nothing       | Everything |
| For everyone  | Read                                                   | Read          | Everything |

Deleting an inbox keeps its replies, which only admins see from then on. If the
same address is added again, its members see them again.

## API

`/api/saved-replies`, with a session or an [API key](users-and-api-keys.md),
which acts as its user.

| Route                            | What it does                                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /api/saved-replies`         | Every reply the caller can use, by name. `?inbox=` keeps one inbox's and everyone's (`403` if not theirs) |
| `POST /api/saved-replies`        | `name`, `body`, `inbox` (`null` for everyone, admins only)                                                |
| `PATCH /api/saved-replies/{id}`  | Any of the three                                                                                          |
| `DELETE /api/saved-replies/{id}` | Deletes it                                                                                                |

A reply is `{ id, name, body, inbox, updatedAt }`, with the variables as
written. A refused text, name or inbox answers `400` with a sentence that says
why. A reply of an inbox the caller cannot open answers `404`; a member who
changes one for everyone gets `403`.

---

**See also:** [Email templates](templates.md) · [Inboxes and timelines](inboxes.md) · [Users and API keys](users-and-api-keys.md)
