/// <summary>
/// POST companies({id})/journalLines with a deep-inserted dimensionSetLines array.
/// Fields are bound to variables and applied in OnInsertRecord so the validation order is fixed:
/// posting date, account, currency, currency factor (from amountLCY), tax fields, amount, dimensions.
/// </summary>
page 50100 "Stabyl Journal Line API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'journalLine';
    EntitySetName = 'journalLines';
    EntityCaption = 'Journal Line';
    EntitySetCaption = 'Journal Lines';
    SourceTable = "Gen. Journal Line";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Lines)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(journalTemplateName; Rec."Journal Template Name") { Caption = 'Journal Template Name'; }
                field(journalBatchName; Rec."Journal Batch Name") { Caption = 'Journal Batch Name'; }
                field(lineNumber; Rec."Line No.") { Caption = 'Line No.'; }
                field(postingDate; PostingDate) { Caption = 'Posting Date'; }
                field(documentNumber; DocumentNo) { Caption = 'Document No.'; }
                field(externalDocumentNumber; ExternalDocNo) { Caption = 'External Document No.'; }
                field(accountType; AccountType) { Caption = 'Account Type'; }
                field(accountNumber; AccountNo) { Caption = 'Account No.'; }
                field(description; Description) { Caption = 'Description'; }
                field(currencyCode; CurrencyCode) { Caption = 'Currency Code'; }
                field(amount; Amount) { Caption = 'Amount'; }
                field(amountLCY; AmountLCY) { Caption = 'Amount (LCY)'; }
                field(icPartnerCode; ICPartnerCode) { Caption = 'IC Partner Code'; }
                // Tax (from 1.0.0.15): set on a base line the Stabyl engine tagged with a GST/HST, VAT or
                // sales tax code, so BC works the tax out and writes its tax entries
                field(genPostingType; GenPostingType) { Caption = 'Gen. Posting Type (Sale, Purchase)'; }
                field(genBusPostingGroup; GenBusPostingGroup) { Caption = 'Gen. Bus. Posting Group'; }
                field(genProdPostingGroup; GenProdPostingGroup) { Caption = 'Gen. Prod. Posting Group'; }
                field(vatBusPostingGroup; VATBusPostingGroup) { Caption = 'VAT Bus. Posting Group'; }
                field(vatProdPostingGroup; VATProdPostingGroup) { Caption = 'VAT Prod. Posting Group'; }
                field(taxAreaCode; TaxAreaCode) { Caption = 'Tax Area Code'; }
                field(taxGroupCode; TaxGroupCode) { Caption = 'Tax Group Code'; }
                field(taxLiable; TaxLiable) { Caption = 'Tax Liable'; }
                field(vatAmount; VATAmount) { Caption = 'VAT Amount (the engine''s tax, within Max. VAT Difference)'; }
                field(currencyFactor; Rec."Currency Factor") { Caption = 'Currency Factor'; Editable = false; }
                field(dimensionSetId; Rec."Dimension Set ID") { Caption = 'Dimension Set ID'; Editable = false; }
                // Read-only (from 1.0.0.20): other extensions' fields on the line as their captions read now
                // (e.g. MEM's entity, captioned after MEM's entity term), for diagnosing a posting check
                field(extensionFields; ExtensionFields) { Caption = 'Extension Fields'; Editable = false; }
                part(dimensionSetLines; "Stabyl Dim. Line API")
                {
                    Caption = 'Dimension Set Lines';
                    EntityName = 'dimensionSetLine';
                    EntitySetName = 'dimensionSetLines';
                    SubPageLink = "Journal Template Name" = field("Journal Template Name"), "Journal Batch Name" = field("Journal Batch Name"), "Journal Line No." = field("Line No.");
                }
            }
        }
    }

    var
        StabylPostingMgt: Codeunit "Stabyl Posting Mgt.";
        DeepInsertCtx: Codeunit "Stabyl Deep Insert Ctx";
        PostingDate: Date;
        DocumentNo: Code[20];
        ExternalDocNo: Code[35];
        AccountType: Text[30];
        AccountNo: Code[20];
        Description: Text[100];
        CurrencyCode: Code[10];
        Amount: Decimal;
        AmountLCY: Decimal;
        ICPartnerCode: Code[20];
        GenPostingType: Text[30];
        GenBusPostingGroup: Code[20];
        GenProdPostingGroup: Code[20];
        VATBusPostingGroup: Code[20];
        VATProdPostingGroup: Code[20];
        TaxAreaCode: Code[20];
        TaxGroupCode: Code[20];
        TaxLiable: Boolean;
        VATAmount: Decimal;
        ExtensionFields: Text;

    trigger OnAfterGetRecord()
    begin
        ExtensionFields := StabylPostingMgt.DescribeExtensionFields(Rec);
        PostingDate := Rec."Posting Date";
        DocumentNo := Rec."Document No.";
        ExternalDocNo := Rec."External Document No.";
        AccountType := Format(Rec."Account Type");
        AccountNo := Rec."Account No.";
        Description := Rec.Description;
        CurrencyCode := Rec."Currency Code";
        Amount := Rec.Amount;
        AmountLCY := Rec."Amount (LCY)";
        ICPartnerCode := Rec."IC Partner Code";
        GenPostingType := Format(Rec."Gen. Posting Type");
        GenBusPostingGroup := Rec."Gen. Bus. Posting Group";
        GenProdPostingGroup := Rec."Gen. Prod. Posting Group";
        VATBusPostingGroup := Rec."VAT Bus. Posting Group";
        VATProdPostingGroup := Rec."VAT Prod. Posting Group";
        TaxAreaCode := Rec."Tax Area Code";
        TaxGroupCode := Rec."Tax Group Code";
        TaxLiable := Rec."Tax Liable";
        VATAmount := Rec."VAT Amount";
    end;

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    begin
        StabylPostingMgt.SetTax(GenPostingType, GenBusPostingGroup, GenProdPostingGroup, VATBusPostingGroup, VATProdPostingGroup, TaxAreaCode, TaxGroupCode, TaxLiable, VATAmount);
        StabylPostingMgt.InitJournalLine(Rec, Rec."Journal Template Name", Rec."Journal Batch Name", Rec."Line No.", PostingDate, DocumentNo, ExternalDocNo,
            AccountType, AccountNo, Description, CurrencyCode, Amount, AmountLCY, ICPartnerCode);
        DeepInsertCtx.SetCurrentLine(Rec."Journal Template Name", Rec."Journal Batch Name", Rec."Line No.");
        // Let the platform insert the prepared record: it then holds the real record (SystemId, keys),
        // which the deep-inserted dimensionSetLines link to. Inserting here and returning false leaves
        // the platform with a blank copy ("Gen. Journal Line does not exist ... Line No.='0'").
        exit(true);
    end;

    trigger OnModifyRecord(): Boolean
    begin
        Error('Journal lines are insert-only through this API. Delete the line in Business Central and post it again.');
    end;
}
