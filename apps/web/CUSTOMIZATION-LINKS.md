# Website inquiries, Grok invoices, and customer customization

The website collects quotation inquiries. It keeps pricing validation and traffic analytics, saves the inquiry to the Events sheet, and archives structured details in Drive. It does not generate quotation PDFs, invoice PDFs, or business document numbers. Grok issues the official documents and manages their numbering in the team's Google records. Use the same numbering source for online and offline work.

## Railway and Google setup

Use the existing `CUSTOMIZATION_BOT_KEY`, `CUSTOMIZATION_LINK_BASE_URL`, `GOOGLE_DRIVE_FOLDER_ID`, `GOOGLE_SHEETS_SPREADSHEET_ID` and optional `GOOGLE_SHEETS_TAB` (defaults to `Events`). The Google identity needs write access to the archive folder and spreadsheet and read access to the source invoice PDFs. Use `GOOGLE_SERVICE_ACCOUNT_JSON` for a Shared Drive, or `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` and `GOOGLE_OAUTH_REFRESH_TOKEN` for user OAuth. Enable the Drive and Sheets APIs. Configure Google before accepting website inquiries.

Add a separate `ADMIN_INVOICE_VIEW_KEY` for the website's **Invoice List**. The viewer fetches archived rows and opens invoice PDFs using each admin's Google Drive permissions. The viewer key cannot issue customer links.

Generate the Prisma client and apply the pending migrations with `npm exec -- prisma migrate deploy` from the repository root in the API deployment environment. Deploy both the API and frontend. Existing Sheets headers and legacy rows are preserved. New rows leave the historical quotation and invoice number columns blank.

## Grok tool contract

Use the Railway API origin and `Authorization: Bearer <CUSTOMIZATION_BOT_KEY>` for these actions. Inject the credential from the tool's secret storage and keep it out of chat.

1. **Find an inquiry or booking:** `GET /api/admin/customization-links/events?q=<customer name or event ID>`. Returns event ID, customer, event dates/address, archived notes and amount, status, and Drive references. An online inquiry is `INQUIRY` and its ID starts with `inquiry_`. The ID is only used for linking records.
2. **Archive an issued invoice:** Once Grok has made the official invoice PDF and saved it in Drive, call `POST /api/admin/customization-links/events` with the JSON below. This makes it visible on the admin's read-only Invoice List immediately, even if customization isn't needed. An offline event omits `inquiryId`. Use the Drive file ID from the private PDF link, not the invoice number. Reuse the same source PDF ID for later link requests.
3. **Issue a customer link:** After the admin confirms the booking, dates, and designs, call `POST /api/admin/customization-links/event-links` with the same body, plus `"bookingConfirmed": true` and at least one selected option. There is no separate website Mark Ready action and no website invoice row or payment-receipt upload prerequisite. Booking confirmation is the admin's decision and website submission or mere existence of a Drive PDF does not confirm payment.
4. Return the complete `url` and `expiresAt` to the admin. Preserve the part after `#`. The admin sends it to the customer manually. Do not send it to the customer directly.

Example body:

```json
{
  "sourceFileId": "<GOOGLE_DRIVE_PDF_FILE_ID>",
  "customerName": "Example Customer",
  "eventAddress": "Example Venue, Kuala Lumpur",
  "serviceDates": [{"serviceDate":"2027-01-10","startTime":"09:00","endTime":"13:00"}],
  "options": ["cart", "sleeve"],
  "designMode": "same",
  "amount": 1175
}
```

For an online inquiry, include its `inquiryId` from the search response and use the same customer name. Valid design option IDs are `cart`, `sleeve`, `sticker`, `foamBoard`, `menu` and `latte`. Use local event times in 24-hour format. Design mode defaults to `same`; use `per-date` when the date-specific designs differ. A link lasts seven days and reissuing it replaces the previous link for the same event. A completed submission cannot be reopened by issuing another link. Check the event status if a response was lost before retrying.

The customer form writes artwork to the event's Drive folder and details to its existing Sheets row. Successful submission locks the event dates and marks the event `COMPLETED`. Check the resulting event through `GET /events`. Existing legacy invoice links remain compatible with their original rules. Use the new endpoints above for new work.

## Deployment smoke test

Use a dedicated sample invoice PDF and a test date. Submit a website inquiry, verify its Google row has no business numbers, then find the inquiry through the Grok API. Register the Drive PDF and check Invoice List using the viewer key. Issue a link, upload sample artwork, and check that the same row becomes `COMPLETED` and that Lock Dates shows the date. Use a staging Google folder and spreadsheet for tests that must leave production records alone.
