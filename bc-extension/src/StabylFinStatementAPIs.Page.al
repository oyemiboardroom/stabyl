// Financial statement set-up used by `npm run bc:setup`: G/L account categories (the lines of
// BC's generated Balance Sheet and Income Statement) and the financial reports' status.

page 50110 "Stabyl G/L Acc. Category API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'accountCategory';
    EntitySetName = 'accountCategories';
    EntityCaption = 'G/L Account Category';
    EntitySetCaption = 'G/L Account Categories';
    SourceTable = "G/L Account Category";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    DeleteAllowed = false;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Categories)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(entryNo; Rec."Entry No.") { Caption = 'Entry No.'; Editable = false; }
                field(parentEntryNo; Rec."Parent Entry No.") { Caption = 'Parent Entry No.'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(accountCategory; CategoryTxt) { Caption = 'Account Category (assets | liabilities | equity | income | costOfGoodsSold | expense)'; Editable = false; }
                field(cashFlow; CashFlowTxt) { Caption = 'Cash flow (none | operating | investing | financing | cash | retainedEarnings | distribution)'; }
                field(indentation; Rec.Indentation) { Caption = 'Indentation'; Editable = false; }
                // Order among siblings: PATCH it to move a category (the presentation order follows)
                field(sequenceNo; Rec."Sibling Sequence No.") { Caption = 'Sibling Sequence No.'; }
                field(presentationOrder; Rec."Presentation Order") { Caption = 'Presentation Order'; Editable = false; }
                field(standard; Rec."System Generated") { Caption = 'Standard (system generated)'; Editable = false; }
                // Write-only on insert: the sibling to place the new category after (0 = last)
                field(insertAfterEntryNo; InsertAfterEntryNo) { Caption = 'Insert After Entry No.'; }
            }
        }
    }

    var
        StabylFinStatements: Codeunit "Stabyl Fin. Statements";
        CategoryTxt: Text[30];
        CashFlowTxt: Text[30];
        InsertAfterEntryNo: Integer;

    trigger OnAfterGetRecord()
    begin
        CategoryTxt := CopyStr(StabylFinStatements.CategoryText(Rec."Account Category"), 1, MaxStrLen(CategoryTxt));
        CashFlowTxt := CopyStr(StabylFinStatements.CashFlowText(Rec."Additional Report Definition"), 1, MaxStrLen(CashFlowTxt));
    end;

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    var
        EntryNo: Integer;
    begin
        EntryNo := StabylFinStatements.AddSubcategory(InsertAfterEntryNo, Rec."Parent Entry No.", Rec.Description, CashFlowTxt);
        Rec.Get(EntryNo);
        exit(false);
    end;

    trigger OnModifyRecord(): Boolean
    begin
        Rec."Additional Report Definition" := StabylFinStatements.CashFlowOption(CashFlowTxt);
        Rec.UpdatePresentationOrder(); // recomputes Presentation Order from the sequence and saves the record
        exit(false);
    end;
}

page 50111 "Stabyl Financial Report API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'financialReport';
    EntitySetName = 'financialReports';
    EntityCaption = 'Financial Report';
    EntitySetCaption = 'Financial Reports';
    SourceTable = "Financial Report";
    ODataKeyFields = SystemId;
    Editable = false;
    InsertAllowed = false;
    ModifyAllowed = false;
    DeleteAllowed = false;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Reports)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; }
                field(name; Rec.Name) { Caption = 'Name'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(rowDefinition; Rec."Financial Report Row Group") { Caption = 'Row Definition'; }
                field(columnDefinition; Rec."Financial Report Column Group") { Caption = 'Column Definition'; }
                field(status; Rec.Status) { Caption = 'Status'; }
                field(statusBlocked; Rec."Status Blocked") { Caption = 'Status Blocked'; }
                field(rowDefinitionStatus; RowStatus) { Caption = 'Row Definition Status'; }
                field(columnDefinitionStatus; ColumnStatus) { Caption = 'Column Definition Status'; }
            }
        }
    }

    var
        RowStatus: Code[10];
        ColumnStatus: Code[10];

    trigger OnAfterGetRecord()
    var
        AccScheduleName: Record "Acc. Schedule Name";
        ColumnLayoutName: Record "Column Layout Name";
    begin
        Clear(RowStatus);
        Clear(ColumnStatus);
        if AccScheduleName.Get(Rec."Financial Report Row Group") then
            RowStatus := AccScheduleName.Status;
        if ColumnLayoutName.Get(Rec."Financial Report Column Group") then
            ColumnStatus := ColumnLayoutName.Status;
    end;
}
