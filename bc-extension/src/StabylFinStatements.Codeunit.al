/// <summary>
/// Financial statement set-up for `npm run bc:setup`: the G/L account categories that BC's
/// standard Balance Sheet, Income Statement, Cash Flow and Retained Earnings reports are built
/// from, and the generation and activation of those four reports.
/// </summary>
codeunit 50102 "Stabyl Fin. Statements"
{
    Access = Internal;

    var
        ActiveTok: Label 'ACTIVE', Locked = true;
        ActiveNameTxt: Label 'Active', MaxLength = 50;
        ActiveDescTxt: Label 'Definition has been tested and is available to users', MaxLength = 100;
        UnknownCashFlowErr: Label 'Unknown cashFlow "%1". Use one of: none, operating, investing, financing, cash, retainedEarnings, distribution.', Comment = '%1 = value sent';
        ParentRequiredErr: Label 'parentEntryNo must name an existing G/L account category.';

    /// <summary>Creates BC's standard category tree when the company has none.</summary>
    procedure EnsureCategories()
    var
        GLAccountCategory: Record "G/L Account Category";
        GLAccountCategoryMgt: Codeunit "G/L Account Category Mgt.";
    begin
        if GLAccountCategory.IsEmpty() then
            GLAccountCategoryMgt.InitializeAccountCategories();
    end;

    /// <summary>Adds a subcategory under ParentEntryNo (same account category as the parent).</summary>
    procedure AddSubcategory(InsertAfterEntryNo: Integer; ParentEntryNo: Integer; Description: Text[80]; CashFlow: Text): Integer
    var
        Parent: Record "G/L Account Category";
        GLAccountCategoryMgt: Codeunit "G/L Account Category Mgt.";
    begin
        if (ParentEntryNo = 0) or not Parent.Get(ParentEntryNo) then
            Error(ParentRequiredErr);
        exit(GLAccountCategoryMgt.AddCategory(InsertAfterEntryNo, ParentEntryNo, Parent."Account Category", Description, false, CashFlowOption(CashFlow)));
    end;

    procedure CashFlowOption(CashFlow: Text): Integer
    begin
        case CashFlow of
            '', 'none':
                exit(0);
            'operating':
                exit(1);
            'investing':
                exit(2);
            'financing':
                exit(3);
            'cash':
                exit(4);
            'retainedEarnings':
                exit(5);
            'distribution':
                exit(6);
        end;
        Error(UnknownCashFlowErr, CashFlow);
    end;

    procedure CashFlowText(Value: Integer): Text
    begin
        case Value of
            1:
                exit('operating');
            2:
                exit('investing');
            3:
                exit('financing');
            4:
                exit('cash');
            5:
                exit('retainedEarnings');
            6:
                exit('distribution');
        end;
        exit('none');
    end;

    procedure CategoryText(Value: Integer): Text
    begin
        case Value of
            1:
                exit('assets');
            2:
                exit('liabilities');
            3:
                exit('equity');
            4:
                exit('income');
            5:
                exit('costOfGoodsSold');
            6:
                exit('expense');
        end;
        exit('');
    end;

    /// <summary>
    /// Creates the four standard financial reports if missing, rebuilds their row definitions from
    /// the current account categories, and moves the reports and their row and column definitions
    /// out of the blocked DRAFT status to ACTIVE.
    /// </summary>
    procedure GenerateAndActivate()
    var
        GLSetup: Record "General Ledger Setup";
        GLAccountCategoryMgt: Codeunit "G/L Account Category Mgt.";
    begin
        EnsureCategories();
        GLAccountCategoryMgt.InitializeStandardAccountSchedules();
        Commit();
        Codeunit.Run(Codeunit::"Categ. Generate Acc. Schedules");
        EnsureActiveStatus();
        GLSetup.Get();
        Activate(GLSetup."Fin. Rep. for Balance Sheet");
        Activate(GLSetup."Fin. Rep. for Income Stmt.");
        Activate(GLSetup."Fin. Rep. for Cash Flow Stmt");
        Activate(GLSetup."Fin. Rep. for Retained Earn.");
    end;

    /// <summary>
    /// Creates calendar fiscal years of 12 monthly accounting periods (as Create Fiscal Year does)
    /// from January of the earliest year in use through the end of next year. Without accounting
    /// periods the financial reports' Net Change columns have no period and show nothing.
    /// </summary>
    procedure EnsureFiscalYears()
    var
        AccountingPeriod: Record "Accounting Period";
        GLSetup: Record "General Ledger Setup";
        GLEntry: Record "G/L Entry";
        FirstDate: Date;
        Target: Date;
        i: Integer;
    begin
        if AccountingPeriod.IsEmpty() then begin
            FirstDate := Today();
            GLSetup.Get();
            if (GLSetup."Allow Posting From" <> 0D) and (GLSetup."Allow Posting From" < FirstDate) then
                FirstDate := GLSetup."Allow Posting From";
            GLEntry.SetCurrentKey("G/L Account No.", "Posting Date");
            GLEntry.SetLoadFields("Posting Date");
            if GLEntry.FindSet() then
                repeat
                    if (GLEntry."Posting Date" <> 0D) and (NormalDate(GLEntry."Posting Date") < FirstDate) then
                        FirstDate := NormalDate(GLEntry."Posting Date");
                until GLEntry.Next() = 0;
            RunCreateFiscalYear(DMY2Date(1, 1, Date2DMY(FirstDate, 3)));
        end;
        Target := CalcDate('<CY+1Y>', Today());
        for i := 1 to 20 do begin
            AccountingPeriod.FindLast();
            if AccountingPeriod."Starting Date" > Target then
                exit;
            RunCreateFiscalYear(AccountingPeriod."Starting Date");
        end;
    end;

    local procedure RunCreateFiscalYear(StartingDate: Date)
    var
        CreateFiscalYear: Report "Create Fiscal Year";
        PeriodLength: DateFormula;
    begin
        Evaluate(PeriodLength, '<1M>');
        CreateFiscalYear.InitializeRequest(12, PeriodLength, StartingDate);
        CreateFiscalYear.HideConfirmationDialog(true);
        CreateFiscalYear.UseRequestPage(false);
        CreateFiscalYear.Run();
    end;

    local procedure EnsureActiveStatus()
    var
        FinancialReportStatus: Record "Financial Report Status";
    begin
        if FinancialReportStatus.Get(ActiveTok) then begin
            if FinancialReportStatus.Blocked then begin
                FinancialReportStatus.Blocked := false;
                FinancialReportStatus.Modify();
            end;
            exit;
        end;
        FinancialReportStatus.Init();
        FinancialReportStatus.Code := ActiveTok;
        FinancialReportStatus.Name := ActiveNameTxt;
        FinancialReportStatus.Description := ActiveDescTxt;
        FinancialReportStatus.Blocked := false;
        FinancialReportStatus.Insert();
    end;

    local procedure Activate(Name: Code[10])
    var
        FinancialReport: Record "Financial Report";
        AccScheduleName: Record "Acc. Schedule Name";
        ColumnLayoutName: Record "Column Layout Name";
    begin
        if (Name = '') or not FinancialReport.Get(Name) then
            exit;
        if FinancialReport.Status <> ActiveTok then begin
            FinancialReport.Status := ActiveTok;
            FinancialReport.Modify();
        end;
        if AccScheduleName.Get(FinancialReport."Financial Report Row Group") then
            if AccScheduleName.Status <> ActiveTok then begin
                AccScheduleName.Status := ActiveTok;
                AccScheduleName.Modify();
            end;
        if ColumnLayoutName.Get(FinancialReport."Financial Report Column Group") then
            if ColumnLayoutName.Status <> ActiveTok then begin
                ColumnLayoutName.Status := ActiveTok;
                ColumnLayoutName.Modify();
            end;
    end;
}
