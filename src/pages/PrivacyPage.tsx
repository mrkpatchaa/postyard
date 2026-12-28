import LegalLayout from "@/components/LegalLayout";

export default function PrivacyPage() {
  return (
    <LegalLayout
      title="Postyard software and privacy"
      lastUpdated="December 27, 2026"
    >
      <p>
        <strong>Postyard</strong> is open-source software that runs in your own
        Cloudflare account. The Postyard project does <strong>not</strong>{" "}
        operate a centralized service and does not collect, receive, or store
        any data from Postyard deployments. This policy explains how data flows
        through a typical deployment so you can evaluate it for your own use,
        and what limited information the project's website and repository
        collect.
      </p>

      <h2>1. Who is the data controller?</h2>
      <p>
        Because Postyard is self-hosted, <strong>the operator</strong> — the
        person or organization that deploys Postyard to a Cloudflare account —
        is the data controller for any personal data processed by that
        deployment. The Postyard project is not a processor or sub-processor; it
        provides source code only.
      </p>
      <p>
        If you are using a Postyard instance that someone else operates (for
        example, your employer), questions about your personal data should be
        directed to that operator, not to the project.
      </p>

      <h2>2. What a Postyard deployment processes</h2>
      <p>
        When you deploy Postyard, the following categories of data flow through
        Cloudflare bindings configured in your <code>wrangler.jsonc</code>:
      </p>
      <ul>
        <li>
          <strong>Inbound email content</strong> — subject, headers, body (plain
          text and HTML), and attachments — received via Cloudflare Email
          Routing, or read from a connected Gmail or Outlook mailbox, and stored
          in your D1 database and R2 bucket.
        </li>
        <li>
          <strong>Sender metadata</strong> — names and email addresses of people
          who email your configured inboxes, plus aggregated counts (total
          messages, unread count, last activity time).
        </li>
        <li>
          <strong>Outbound email</strong> — messages composed and sent through
          the UI or API, persisted in your D1 database. Delivery is performed by
          the email provider that the operator chooses (see section 5).
        </li>
        <li>
          <strong>Authentication state</strong> — user accounts (name, email,
          hashed credentials), session tokens, and registered passkeys, all
          managed by{" "}
          <a
            href="https://www.better-auth.com/"
            target="_blank"
            rel="noreferrer"
          >
            Better Auth
          </a>{" "}
          and stored in D1. Each session keeps the IP address and browser it was
          opened with. The audit log keeps them for each action it records from
          a browser, an API client or a connected app.
        </li>
        <li>
          <strong>Campaign statistics</strong> — a campaign can record when it
          was opened and which links were clicked. This is done by the instance
          itself, not by a third party.
        </li>
        <li>
          <strong>Push subscriptions</strong> — if you opt in to browser push
          notifications, the endpoint and keys for your device and the name of
          your browser are stored so the worker can deliver alerts.
        </li>
      </ul>
      <p>
        The deployment keeps this data in your Cloudflare account. Some of it
        also goes to other services, or stays in the browser: sections 4 to 7
        say what and when. The Postyard maintainers have no access to it.
      </p>

      <h2>3. Where data is stored</h2>
      <p>
        The server side of a Postyard deployment keeps its data in Cloudflare
        services that the operator provisions:
      </p>
      <ul>
        <li>
          <strong>Cloudflare D1</strong> (SQLite) — relational data: inboxes,
          people, emails, sequences, templates, sessions.
        </li>
        <li>
          <strong>Cloudflare R2</strong> — email attachments, original messages,
          and the files of imports, exports and backups.
        </li>
        <li>
          <strong>Cloudflare Queues</strong> — background work, such as
          scheduled outbound emails for sequences and campaigns.
        </li>
        <li>
          <strong>Cloudflare Durable Objects</strong> — short-lived per-user
          notification state for live updates, and the chats with the mail
          agent.
        </li>
      </ul>
      <p>
        Cloudflare's own privacy practices apply to this storage; see{" "}
        <a
          href="https://www.cloudflare.com/privacypolicy/"
          target="_blank"
          rel="noreferrer"
        >
          cloudflare.com/privacypolicy
        </a>
        . A connected Gmail or Outlook mailbox also keeps its own copy of its
        mail, at Google or Microsoft.
      </p>

      <h2>4. Cookies and local storage</h2>
      <p>
        A deployed Postyard instance sets first-party cookies only, issued by
        Better Auth. They are HTTP-only, scoped to the deployment's domain, and
        contain no third-party identifiers:
      </p>
      <ul>
        <li>
          <strong>Session cookie</strong> — keeps a member signed in.
        </li>
        <li>
          <strong>Passkey cookie</strong> — set when someone registers a passkey
          or signs in with one. It ties the browser's answer to that one
          request, and lasts five minutes.
        </li>
      </ul>
      <p>The browser also keeps some data on the member's own device:</p>
      <ul>
        <li>
          <strong>Until the browser's data is cleared</strong> — display
          settings, and when the notification prompt was closed.
        </li>
        <li>
          <strong>Until the member signs out</strong> — recent searches in the
          Gmail and Outlook layouts. They also go when another person signs in.
        </li>
        <li>
          <strong>In the open tab only</strong> — text that is not sent yet,
          until the server has it, the member signs out or the tab is closed.
        </li>
      </ul>
      <p>
        The app itself loads no third-party analytics, tracking pixels, or
        advertising cookies. A message that a member opens can load images from
        its sender's servers.
      </p>

      <h2>5. Outbound providers</h2>
      <p>
        If the operator enables outbound email, message bodies and recipients
        are passed to one of the following on send:
      </p>
      <ul>
        <li>
          <strong>Cloudflare Email Sending</strong> — see Cloudflare's privacy
          policy.
        </li>
        <li>
          <strong>Resend</strong> — see{" "}
          <a
            href="https://resend.com/legal/privacy-policy"
            target="_blank"
            rel="noreferrer"
          >
            resend.com/legal/privacy-policy
          </a>
          . The operator's API key is stored as a Cloudflare Worker secret and
          is never exposed to the browser.
        </li>
        <li>
          <strong>Postmark</strong> and <strong>Bavimail</strong>, when the
          operator has set them up.
        </li>
        <li>
          <strong>Gmail</strong> and <strong>Outlook</strong> — when a mailbox
          is connected, its mail is read and sent through Google or Microsoft.
        </li>
      </ul>

      <h2>6. AI features</h2>
      <p>
        When someone uses the mail agent, or the operator has turned on
        suggested replies or automatic filing, the text of the messages
        concerned is sent to the AI provider of this instance: Cloudflare
        Workers AI, Anthropic or OpenAI.
      </p>

      <h2>7. Webhooks, connected apps and other recipients</h2>
      <p>
        These can also receive data. What they do with it is up to whoever runs
        them.
      </p>
      <ul>
        <li>
          <strong>Webhook</strong> — the operator can give one web address (URL)
          that is told about mail. For a received message it gets the inbox, the
          sender's name and address, the subject, the first 280 characters of
          the text, the names, types and sizes of attachments, the results of
          the sender checks (SPF, DKIM and DMARC), and a link to the message.
          For a sent message it gets the sender's address, the To and Cc
          addresses, the subject, a link, and what went wrong if it was not
          delivered. It gets no text of a sent message, and no Bcc address.
        </li>
        <li>
          <strong>Connected apps</strong> — a member can connect an app, such as
          an AI assistant, to their account. Every connected app sees the
          member's name, email address and role, and which inboxes they can use.
          If the member allows it, the app can also read, send, change and
          delete mail in those inboxes.
        </li>
        <li>
          <strong>API keys</strong> — a program or mail app that holds a
          member's API key acts as that member.
        </li>
        <li>
          <strong>Forwarding</strong> — the operator can have an inbox forward
          the messages it receives to another address.
        </li>
        <li>
          <strong>Browser notifications</strong> — a notification about new mail
          holds the sender's name, the subject and the first lines. It goes
          through the push service of the browser's maker, and is encrypted on
          the way.
        </li>
        <li>
          <strong>Assistants in the browser</strong> — an AI assistant built
          into a member's browser can read mail through the open page (WebMCP).
          The operator can turn this off.
        </li>
      </ul>

      <h2>8. Data subject rights</h2>
      <p>
        Where applicable law gives you rights over your personal data — such as
        access, correction, deletion, portability, or objection — those rights
        are exercised against the operator of the Postyard instance you're
        communicating with, not the project. The Postyard UI provides admins
        with the tools to honor these requests (per-person view, per-email
        delete, person-level delete).
      </p>

      <h2>9. Children</h2>
      <p>
        Postyard is professional infrastructure software and is not directed to
        children under 16. The project does not knowingly collect data from
        children. Operators should ensure their deployment's audience is
        appropriate.
      </p>

      <h2>10. Project website and repository</h2>
      <p>
        The project's GitHub repository is hosted by GitHub, Inc. and is subject
        to{" "}
        <a
          href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement"
          target="_blank"
          rel="noreferrer"
        >
          GitHub's privacy statement
        </a>
        . The project itself does not run analytics, embed third-party tracking,
        or sell any data.
      </p>

      <h2>11. Security</h2>
      <p>
        Source-code-level security disclosures should follow the process in{" "}
        <a
          href="https://github.com/mrkpatchaa/postyard/blob/main/SECURITY.md"
          target="_blank"
          rel="noreferrer"
        >
          SECURITY.md
        </a>
        . Operators are responsible for the security of their own deployment,
        including credentials, secrets, and access controls.
      </p>

      <h2>12. Changes</h2>
      <p>
        Material updates to this policy will be noted in the{" "}
        <a
          href="https://github.com/mrkpatchaa/postyard/blob/main/CHANGELOG.md"
          target="_blank"
          rel="noreferrer"
        >
          project changelog
        </a>
        .
      </p>

      <h2>13. Contact</h2>
      <p>
        For questions about this policy, open an issue at{" "}
        <a
          href="https://github.com/mrkpatchaa/postyard/issues"
          target="_blank"
          rel="noreferrer"
        >
          github.com/mrkpatchaa/postyard/issues
        </a>
        .
      </p>
    </LegalLayout>
  );
}
