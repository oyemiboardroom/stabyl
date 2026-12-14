codeunit 50100 "Stabyl Posting Mgt."
{
    Access = Internal;

    var
        CustomerDimTok: Label 'CUSTOMER', Locked = true;
        UnknownDimValueErr: Label 'Dimension value %1 does not exist for dimension %2.', Comment = '%1 = value code, %2 = dimension code';
        OnlyGLAccountErr: Label 'accountType must be "G/L Account" (got "%1").', Comment = '%1 = account type sent';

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
        GenJnlLine.Validate(Amount, Amount);
        if (CurrencyCode <> '') and (AmountLCY <> 0) and (GenJnlLine."Amount (LCY)" <> AmountLCY) then
            GenJnlLine."Amount (LCY)" := AmountLCY; // absorb factor rounding; the Stabyl engine already balanced the document in LCY
        if Description <> '' then
            GenJnlLine.Description := Description;
        if ICPartnerCode <> '' then
            GenJnlLine.Validate("IC Partner Code", ICPartnerCode);
    end;

    /// <summary>Adds or replaces one dimension on an inserted journal line.</summary>
    procedure ApplyDimension(TemplateName: Code[10]; BatchName: Code[10]; LineNo: Integer; DimCode: Code[20]; DimValueCode: Code[20])
    var
        GenJnlLine: Record "Gen. Journal Line";
        TempDimSetEntry: Record "Dimension Set Entry" temporary;
        DimMgt: Codeunit DimensionManagement;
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

        GenJnlLine."Dimension Set ID" := DimMgt.GetDimensionSetID(TempDimSetEntry);
        DimMgt.UpdateGlobalDimFromDimSetID(GenJnlLine."Dimension Set ID", GenJnlLine."Shortcut Dimension 1 Code", GenJnlLine."Shortcut Dimension 2 Code");
        GenJnlLine.Modify(true);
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
