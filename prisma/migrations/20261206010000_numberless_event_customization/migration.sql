CREATE TABLE "EventCustomization" (
    "id" TEXT NOT NULL,
    "sourceFileId" TEXT NOT NULL,
    "inquiryId" TEXT,
    "tokenHash" TEXT,
    "expiresAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "form" JSONB NOT NULL,
    CONSTRAINT "EventCustomization_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EventCustomization_sourceFileId_key" ON "EventCustomization"("sourceFileId");
CREATE UNIQUE INDEX "EventCustomization_inquiryId_key" ON "EventCustomization"("inquiryId");
CREATE UNIQUE INDEX "EventCustomization_tokenHash_key" ON "EventCustomization"("tokenHash");
