/** What an empty mail folder says, in the default and the Gmail layout. */
export const FOLDER_EMPTY: Record<string, { title: string; body: string }> = {
  inbox: {
    title: "Your inbox is empty",
    body: "New mail sent to any of your inboxes shows up here.",
  },
  starred: {
    title: "No starred messages",
    body: "Stars let you give conversations a special status to make them easier to find. To star one, click the star outline beside any conversation.",
  },
  snoozed: {
    title: "Nothing snoozed",
    body: "Snoozed conversations leave your inbox and come back to the top at the time you choose.",
  },
  sent: { title: "No sent messages", body: "" },
  drafts: {
    title: "You don't have any saved drafts",
    body: "Saving a draft lets you keep a reply you aren't ready to send yet.",
  },
  sequenced: {
    title: "No sequenced conversations",
    body: "People enrolled in a sequence show up here while their follow-ups are scheduled.",
  },
  trash: {
    title: "No conversations in Trash",
    body: "Deleted conversations wait here until you empty Trash or delete them forever. New mail brings a conversation back.",
  },
  archive: {
    title: "Nothing archived",
    body: "Archived conversations stay out of your inbox until someone replies.",
  },
};

/** An empty list with only the Unread filter on. */
export const UNREAD_EMPTY = {
  title: "No unread mail",
  body: "You're all caught up.",
};
