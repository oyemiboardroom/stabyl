codeunit 50100 "Stabyl Posting Mgt."
{
    Access = Internal;

    var
        CustomerDimTok: Label 'CUSTOMER', Locked = true;
        EntityCodeFieldTok: Label 'Company Code', Locked = true;
        MemEntityFieldTok: Label 'BssiEntityID', Locked = true;
        MemLineEntityFieldTok: Label 'Bssi Line Entity', Locked = true;
        UnknownDimValueErr: Label 'Dimension value %1 does not exist for dimension %2.', Comment = '%1 = value code, %2 = dimension code';
        OnlyGLAccountErr: Label 'accountType must be "G/L Account" (got "%1").', Comment = '%1 = account type sent';
        GenPostingTypeErr: Label 'genPostingType must be "Sale", "Purchase" or blank (got "%1").', Comment = '%1 = value sent';
        PendingGenPostingType: Text[30];
        PendingGenBusPostingGroup: Code[20];
        PendingGenProdPostingGroup: Code[20];
        PendingVATBusPostingGroup: Code[20];
        PendingVATProdPostingGroup: Code[20];
        PendingTaxAreaCode: Code[20];
        PendingTaxGroupCode: Code[20];
        PendingTaxLiable: Boolean;
        PendingVATAmount: Decimal;

    /// <summary>The tax fields of the next InitJournalLine (blank: the G/L account's own).</summary>
    procedure SetTax(GenPostingType: Text[30]; GenBusPostingGroup: Code[20]; GenProdPostingGroup: Code[20]; VATBusPostingGroup: Code[20]; VATProdPostingGroup: Code[20];
        TaxAreaCode: Code[20]; TaxGroupCode: Code[20]; TaxLiable: Boolean; VATAmount: Decimal)
    begin
        PendingGenPostingType := GenPostingType;
        PendingGenBusPostingGroup := GenBusPostingGroup;
        PendingGenProdPostingGroup := GenProdPostingGroup;
        PendingVATBusPostingGroup := VATBusPostingGroup;
        PendingVATProdPostingGroup := VATProdPostingGroup;
        PendingTaxAreaCode := TaxAreaCode;
        PendingTaxGroupCode := TaxGroupCode;
        PendingTaxLiable := TaxLiable;
        PendingVATAmount := VATAmount;
    end;

    // After the account (which copies the G/L account card's posting groups) and before Amount, so
    // BC works the tax out from these when the amount is validated.
    local procedure ApplyTax(var GenJnlLine: Record "Gen. Journal Line")
    begin
        if (PendingGenPostingType = '') and (PendingTaxAreaCode = '') and (PendingTaxGroupCode = '') then
            exit;
        case PendingGenPostingType of
            '':
                ;
            'Sale':
                GenJnlLine.Validate("Gen. Posting Type", GenJnlLine."Gen. Posting Type"::Sale);
            'Purchase':
                GenJnlLine.Validate("Gen. Posting Type", GenJnlLine."Gen. Posting Type"::Purchase);
            else
                Error(GenPostingTypeErr, PendingGenPostingType);
        end;
        if PendingGenBusPostingGroup <> '' then
            GenJnlLine.Validate("Gen. Bus. Posting Group", PendingGenBusPostingGroup);
        if PendingGenProdPostingGroup <> '' then
            GenJnlLine.Validate("Gen. Prod. Posting Group", PendingGenProdPostingGroup);
        if PendingVATBusPostingGroup <> '' then
            GenJnlLine.Validate("VAT Bus. Posting Group", PendingVATBusPostingGroup);
        if PendingVATProdPostingGroup <> '' then
            GenJnlLine.Validate("VAT Prod. Posting Group", PendingVATProdPostingGroup);
        GenJnlLine.Validate("Tax Area Code", PendingTaxAreaCode);
        GenJnlLine.Validate("Tax Group Code", PendingTaxGroupCode);
        GenJnlLine.Validate("Tax Liable", PendingTaxLiable);
    end;

    /// <summary>Builds a journal line the way the Stabyl service sends it. Called before Insert.</summary>
    procedure InitJournalLine(var GenJnlLine: Record "Gen. Journal Line"; TemplateName: Code[10]; BatchName: Code[10]; LineNo: Integer;
        PostingDate: Date; DocumentNo: Code[20]; ExternalDocNo: Code[35]; AccountType: Text; AccountNo: Code[20];
        Description: Text[100]; CurrencyCode: Code[10]; Amount: Decimal; AmountLCY: Decimal; ICPartnerCode: Code[20])
    var
        GenJnlBatch: Record "Gen. Journal Batch";
    begin
        if not (AccountType in ['', 'G/L Account', 'G_x002F_L_x0020_Account', 'glAccount']) then
            Error(OnlyGLAccountErr, AccountType);
        GenJnlBatch.Get(TemplateName, BatchName);

        GenJnlLine.Init();
        GenJnlLine."Journal Template Name" := TemplateName;
        GenJnlLine."Journal Batch Name" := BatchName;
        GenJnlLine."Line No." := LineNo;
        GenJnlLine."Source Code" := GetSourceCode(TemplateName);
        GenJnlLine.Validate("Posting Date", PostingDate);
        GenJnlLine."Document No." := DocumentNo;
        GenJnlLine."External Document No." := ExternalDocNo;
        GenJnlLine.Validate("Account Type", GenJnlLine."Account Type"::"G/L Account");
        GenJnlLine.Validate("Account No.", AccountNo);
        GenJnlLine.Validate("Currency Code", CurrencyCode);
        // Post at the deal rate: currency factor = FCY per 1 LCY for this line
        if (CurrencyCode <> '') and (Amount <> 0) and (AmountLCY <> 0) then
            GenJnlLine.Validate("Currency Factor", Amount / AmountLCY);
        ApplyTax(GenJnlLine);
        GenJnlLine.Validate(Amount, Amount);
        if PendingVATAmount <> 0 then
            GenJnlLine.Validate("VAT Amount", PendingVATAmount); // within Max. VAT Difference Allowed
        if (CurrencyCode <> '') and (AmountLCY <> 0) and (GenJnlLine."Amount (LCY)" <> AmountLCY) then
            GenJnlLine."Amount (LCY)" := AmountLCY; // absorb factor rounding; the Stabyl engine already balanced the document in LCY
        if Description <> '' then
            GenJnlLine.Description := Description;
        if ICPartnerCode <> '' then
            GenJnlLine.Validate("IC Partner Code", ICPartnerCode);
        SetTax('', '', '', '', '', '', '', false, 0); // one line's tax never carries over to the next
    end;

    /// <summary>Adds or replaces one dimension on an inserted journal line.</summary>
    procedure ApplyDimension(TemplateName: Code[10]; BatchName: Code[10]; LineNo: Integer; DimCode: Code[20]; DimValueCode: Code[20])
    var
        GenJnlLine: Record "Gen. Journal Line";
        TempDimSetEntry: Record "Dimension Set Entry" temporary;
        GLSetup: Record "General Ledger Setup";
        DimMgt: Codeunit DimensionManagement;
        EntityCode: Code[20];
    begin
        GenJnlLine.Get(TemplateName, BatchName, LineNo);
        EnsureDimensionValue(DimCode, DimValueCode);

        DimMgt.GetDimensionSet(TempDimSetEntry, GenJnlLine."Dimension Set ID");
        if TempDimSetEntry.Get(GenJnlLine."Dimension Set ID", DimCode) then
            TempDimSetEntry.Delete();
        TempDimSetEntry.Init();
        TempDimSetEntry."Dimension Set ID" := GenJnlLine."Dimension Set ID";
        TempDimSetEntry.Validate("Dimension Code", DimCode);
        TempDimSetEntry.Validate("Dimension Value Code", DimValueCode);
        TempDimSetEntry.Insert();

        GLSetup.Get();
        if (GLSetup."Global Dimension 1 Code" <> '') and (DimCode = GLSetup."Global Dimension 1 Code") then begin
            // Through the field's validation, so extensions that follow the entity dimension (Binary
            // Stream MEM fills its Company Code from it) see the value; it also updates the dimension set
            GenJnlLine.Validate("Shortcut Dimension 1 Code", DimValueCode);
            FillEntityCode(GenJnlLine, DimValueCode);
        end else begin
            EntityCode := GenJnlLine."Shortcut Dimension 1 Code";
            GenJnlLine."Dimension Set ID" := DimMgt.GetDimensionSetID(TempDimSetEntry);
            DimMgt.UpdateGlobalDimFromDimSetID(GenJnlLine."Dimension Set ID", GenJnlLine."Shortcut Dimension 1 Code", GenJnlLine."Shortcut Dimension 2 Code");
            // With MEM the line's dimension set as read back leaves out the entity dimension, so the
            // rebuilt set loses COMPANY and Shortcut Dimension 1 ("Company Code") goes blank, which
            // MEM then refuses to post. Put the entity back through the field's validation.
            if (EntityCode <> '') and (GenJnlLine."Shortcut Dimension 1 Code" <> EntityCode) then
                GenJnlLine.Validate("Shortcut Dimension 1 Code", EntityCode);
        end;
        GenJnlLine.Modify(true);
    end;

    /// <summary>
    /// Binary Stream MEM posts a journal line only with its entity set: "Company Code" in this
    /// tenant, MEM's entity caption renamed to "Company". On the line that is BssiEntityID (the
    /// batch header entity) and "Bssi Line Entity"; both take the entity dimension's value. MEM
    /// fills them from its own journal page, not from an API insert, so they are set here. Found
    /// by name (plus any field captioned "Company Code"), so this extension needn't depend on MEM;
    /// a field MEM has already filled is left alone, and nothing happens where MEM isn't installed.
    /// </summary>
    local procedure FillEntityCode(var GenJnlLine: Record "Gen. Journal Line"; EntityCode: Code[20])
    var
        RecRef: RecordRef;
        FldRef: FieldRef;
        i: Integer;
    begin
        RecRef.GetTable(GenJnlLine);
        for i := 1 to RecRef.FieldCount() do begin
            FldRef := RecRef.FieldIndex(i);
            if (FldRef.Number >= 50000) and (FldRef.Class = FieldClass::Normal) and (FldRef.Type = FieldType::Code) then
                if (FldRef.Name in [MemEntityFieldTok, MemLineEntityFieldTok]) or (FldRef.Caption = EntityCodeFieldTok) then
                    if Format(FldRef.Value) = '' then
                        FldRef.Validate(EntityCode);
        end;
        RecRef.SetTable(GenJnlLine);
    end;

    /// <summary>
    /// "No. Name [Caption] = Value" for each field another extension adds to the line that has a
    /// value, plus any field (extension or not) whose current caption mentions "Company".
    /// </summary>
    procedure DescribeExtensionFields(GenJnlLine: Record "Gen. Journal Line") Result: Text
    var
        RecRef: RecordRef;
        FldRef: FieldRef;
        i: Integer;
        Value: Text;
    begin
        RecRef.GetTable(GenJnlLine);
        for i := 1 to RecRef.FieldCount() do begin
            FldRef := RecRef.FieldIndex(i);
            if (FldRef.Class = FieldClass::Normal) and (FldRef.Number < 2000000000) then begin
                Value := Format(FldRef.Value);
                if ((FldRef.Number >= 50000) and not (Value in ['', '0', 'No', '0001-01-01', ' '])) or (StrPos(LowerCase(FldRef.Caption), 'company') > 0) then
                    Result += StrSubstNo('%1 %2 [%3] = %4; ', FldRef.Number, FldRef.Name, FldRef.Caption, Value);
            end;
        end;
    end;

    /// <summary>Posts every line in the batch without UI (no confirm dialog).</summary>
    procedure PostBatch(GenJnlBatch: Record "Gen. Journal Batch")
    var
        GenJnlLine: Record "Gen. Journal Line";
    begin
        GenJnlLine.SetRange("Journal Template Name", GenJnlBatch."Journal Template Name");
        GenJnlLine.SetRange("Journal Batch Name", GenJnlBatch.Name);
        if GenJnlLine.FindFirst() then
            Codeunit.Run(Codeunit::"Gen. Jnl.-Post Batch", GenJnlLine);
    end;

    /// <summary>Creates the GENERAL-type template if a fresh company doesn't have it yet.</summary>
    procedure EnsureTemplate(TemplateName: Code[10])
    var
        GenJnlTemplate: Record "Gen. Journal Template";
    begin
        if GenJnlTemplate.Get(TemplateName) then
            exit;
        GenJnlTemplate.Init();
        GenJnlTemplate.Name := TemplateName;
        GenJnlTemplate.Description := 'General journal';
        GenJnlTemplate.Validate(Type, GenJnlTemplate.Type::General);
        GenJnlTemplate.Insert(true);
    end;

    local procedure EnsureDimensionValue(DimCode: Code[20]; DimValueCode: Code[20])
    var
        DimValue: Record "Dimension Value";
    begin
        if DimValue.Get(DimCode, DimValueCode) then
            exit;
        // Customer ids are open-ended: create them on first use. Every other value must be set up.
        if DimCode <> CustomerDimTok then
            Error(UnknownDimValueErr, DimValueCode, DimCode);
        DimValue.Init();
        DimValue."Dimension Code" := DimCode;
        DimValue.Code := DimValueCode;
        DimValue.Name := DimValueCode;
        DimValue.Insert(true);
    end;

    local procedure GetSourceCode(TemplateName: Code[10]): Code[10]
    var
        GenJnlTemplate: Record "Gen. Journal Template";
    begin
        if GenJnlTemplate.Get(TemplateName) then
            exit(GenJnlTemplate."Source Code");
    end;
}
