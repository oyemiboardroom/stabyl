// Read-only G/L entries for the duplicate-post check (bc.js), bc:setup's "has entries" and
// Exch. Rate Adjustment checks, the month-end FX reconciliation (service.js) and, in the
// consolidation company, the elimination check per business unit (consolidation.js).
// The standard v2.0 generalLedgerEntries page sits in a separate Microsoft app that a permission
// set in this extension can't reference, so the extension exposes its own.

page 50109 "Stabyl G/L Entry API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'generalLedgerEntry';
    EntitySetName = 'generalLedgerEntries';
    EntityCaption = 'G/L Entry';
    EntitySetCaption = 'G/L Entries';
    SourceTable = "G/L Entry";
    ODataKeyFields = SystemId;
    Editable = false;
    InsertAllowed = false;
    ModifyAllowed = false;
    DeleteAllowed = false;
    DataAccessIntent = ReadOnly;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Entries)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; }
                field(entryNumber; Rec."Entry No.") { Caption = 'Entry No.'; }
                field(postingDate; Rec."Posting Date") { Caption = 'Posting Date'; }
                field(documentNumber; Rec."Document No.") { Caption = 'Document No.'; }
                field(accountNumber; Rec."G/L Account No.") { Caption = 'G/L Account No.'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(debitAmount; Rec."Debit Amount") { Caption = 'Debit Amount'; }
                field(creditAmount; Rec."Credit Amount") { Caption = 'Credit Amount'; }
                field(globalDimension1Code; Rec."Global Dimension 1 Code") { Caption = 'Global Dimension 1 Code'; }
                // For the month-end FX reconciliation: BC's own Exch. Rate Adjustment posts with
                // Source Code EXCHRATADJ; source currency amounts give the FCY balance.
                field(sourceCode; Rec."Source Code") { Caption = 'Source Code'; }
                field(sourceCurrencyCode; Rec."Source Currency Code") { Caption = 'Source Currency Code'; }
                field(sourceCurrencyAmount; Rec."Source Currency Amount") { Caption = 'Source Currency Amount'; }
                // Consolidation company: the business unit an entry was consolidated from (1.0.0.14)
                field(businessUnitCode; Rec."Business Unit Code") { Caption = 'Business Unit Code'; }
            }
        }
    }
}
