CREATE TABLE "TemporaryCustomizationLink" (
    "invoiceId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "options" TEXT[] NOT NULL,
    CONSTRAINT "TemporaryCustomizationLink_pkey" PRIMARY KEY ("invoiceId"),
    CONSTRAINT "TemporaryCustomizationLink_invoiceId_fkey"
        FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TemporaryCustomizationLink_tokenHash_key" ON "TemporaryCustomizationLink"("tokenHash");
