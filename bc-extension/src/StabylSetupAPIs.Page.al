// Set-up entities used by `npm run bc:setup`. The standard v2.0 accounts, dimensions and
// dimensionValues entities are read-only, so the extension exposes insertable versions.

page 50103 "Stabyl G/L Account API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'glAccount';
    EntitySetName = 'glAccounts';
    EntityCaption = 'G/L Account';
    EntitySetCaption = 'G/L Accounts';
    SourceTable = "G/L Account";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Accounts)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(number; Rec."No.") { Caption = 'No.'; }
                field(name; Rec.Name) { Caption = 'Name'; }
                field(incomeBalance; IncomeBalance) { Caption = 'Income/Balance (balanceSheet | incomeStatement)'; }
                // Order matters: Account Type is validated before Totaling (Totaling needs a total type)
                field(accountType; Rec."Account Type") { Caption = 'Account Type (Posting | Total | ...)'; }
                field(totaling; Rec.Totaling) { Caption = 'Totaling'; }
                field(indentation; Rec.Indentation) { Caption = 'Indentation'; }
                field(directPosting; Rec."Direct Posting") { Caption = 'Direct Posting'; }
                field(blocked; Rec.Blocked) { Caption = 'Blocked'; }
                // Read by bc:check: Stabyl revalues these accounts itself (fx.revaluation), so BC's
                // Exch. Rate Adjustment must not. bc:setup --fix-reval turns the flag off.
                field(sourceCurrencyPosting; Rec."Source Currency Posting") { Caption = 'Source Currency Posting'; Editable = false; }
                field(sourceCurrencyCode; Rec."Source Currency Code") { Caption = 'Source Currency Code'; Editable = false; }
                field(sourceCurrencyRevaluation; Rec."Source Currency Revaluation") { Caption = 'Source Currency Revaluation'; }
                field(unrealizedRevaluation; Rec."Unrealized Revaluation") { Caption = 'Unrealized Revaluation'; Editable = false; }
                // Financial statement line (G/L Account Category): set accountSubcategoryEntryNo, BC sets the category
                field(accountCategory; Rec."Account Category") { Caption = 'Account Category'; Editable = false; }
                field(accountSubcategoryEntryNo; Rec."Account Subcategory Entry No.") { Caption = 'Account Subcategory Entry No.'; }
                field(accountSubcategory; Rec."Account Subcategory Descript.") { Caption = 'Account Subcategory'; Editable = false; }
                // Consolidation (from 1.0.0.14): the Stabyl Group account this one consolidates into,
                // and how BC's Consolidate run translates it
                field(consolDebitAccount; Rec."Consol. Debit Acc.") { Caption = 'Consol. Debit Acc.'; }
                field(consolCreditAccount; Rec."Consol. Credit Acc.") { Caption = 'Consol. Credit Acc.'; }
                field(consolTranslationMethod; TranslationMethod)
                {
                    Caption = 'Consol. Translation Method (averageRate | closingRate | historicalRate | compositeRate | equityRate)';

                    trigger OnValidate()
                    begin
                        case TranslationMethod of
                            'averageRate':
                                Rec."Consol. Translation Method" := Rec."Consol. Translation Method"::"Average Rate (Manual)";
                            'closingRate':
                                Rec."Consol. Translation Method" := Rec."Consol. Translation Method"::"Closing Rate";
                            'historicalRate':
                                Rec."Consol. Translation Method" := Rec."Consol. Translation Method"::"Historical Rate";
                            'compositeRate':
                                Rec."Consol. Translation Method" := Rec."Consol. Translation Method"::"Composite Rate";
                            'equityRate':
                                Rec."Consol. Translation Method" := Rec."Consol. Translation Method"::"Equity Rate";
                            else
                                Error('consolTranslationMethod must be averageRate, closingRate, historicalRate, compositeRate or equityRate, not "%1"', TranslationMethod);
                        end;
                    end;
                }
                field(excludeFromConsolidation; Rec."Exclude From Consolidation") { Caption = 'Exclude From Consolidation'; Editable = false; }
            }
        }
    }

    var
        IncomeBalance: Text[30];
        TranslationMethod: Text[30];

    trigger OnAfterGetRecord()
    begin
        if Rec."Income/Balance" = Rec."Income/Balance"::"Income Statement" then
            IncomeBalance := 'incomeStatement'
        else
            IncomeBalance := 'balanceSheet';
        case Rec."Consol. Translation Method" of
            Rec."Consol. Translation Method"::"Average Rate (Manual)":
                TranslationMethod := 'averageRate';
            Rec."Consol. Translation Method"::"Closing Rate":
                TranslationMethod := 'closingRate';
            Rec."Consol. Translation Method"::"Historical Rate":
                TranslationMethod := 'historicalRate';
            Rec."Consol. Translation Method"::"Composite Rate":
                TranslationMethod := 'compositeRate';
            Rec."Consol. Translation Method"::"Equity Rate":
                TranslationMethod := 'equityRate';
        end;
    end;

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    begin
        // Account Type defaults to Posting; Total accounts send accountType + totaling
        if IncomeBalance = 'incomeStatement' then
            Rec.Validate("Income/Balance", Rec."Income/Balance"::"Income Statement")
        else
            Rec.Validate("Income/Balance", Rec."Income/Balance"::"Balance Sheet");
        Rec.Insert(true);
        exit(false);
    end;
}

page 50104 "Stabyl Dimension API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'dimension';
    EntitySetName = 'dimensions';
    EntityCaption = 'Dimension';
    EntitySetCaption = 'Dimensions';
    SourceTable = Dimension;
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Dimensions)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(name; Rec.Name) { Caption = 'Name'; }
            }
        }
    }
}

page 50105 "Stabyl Dimension Value API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'dimensionValue';
    EntitySetName = 'dimensionValues';
    EntityCaption = 'Dimension Value';
    EntitySetCaption = 'Dimension Values';
    SourceTable = "Dimension Value";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Values)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(dimensionCode; Rec."Dimension Code") { Caption = 'Dimension Code'; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(name; Rec.Name) { Caption = 'Name'; }
            }
        }
    }
}

page 50106 "Stabyl Currency API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'currency';
    EntitySetName = 'currencies';
    EntityCaption = 'Currency';
    EntitySetCaption = 'Currencies';
    SourceTable = Currency;
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Currencies)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(realizedGainsAccount; Rec."Realized Gains Acc.") { Caption = 'Realized Gains Acc.'; }
                field(realizedLossesAccount; Rec."Realized Losses Acc.") { Caption = 'Realized Losses Acc.'; }
                field(unrealizedGainsAccount; Rec."Unrealized Gains Acc.") { Caption = 'Unrealized Gains Acc.'; }
                field(unrealizedLossesAccount; Rec."Unrealized Losses Acc.") { Caption = 'Unrealized Losses Acc.'; }
            }
        }
    }
}

page 50107 "Stabyl Exchange Rate API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'exchangeRate';
    EntitySetName = 'exchangeRates';
    EntityCaption = 'Currency Exchange Rate';
    EntitySetCaption = 'Currency Exchange Rates';
    SourceTable = "Currency Exchange Rate";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Rates)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(currencyCode; Rec."Currency Code") { Caption = 'Currency Code'; }
                field(startingDate; Rec."Starting Date") { Caption = 'Starting Date'; }
                field(exchangeRateAmount; Rec."Exchange Rate Amount") { Caption = 'Exchange Rate Amount (units of currency)'; }
                field(relationalExchangeRateAmount; Rec."Relational Exch. Rate Amount") { Caption = 'Relational Exch. Rate Amount (units of LCY)'; }
            }
        }
    }

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    begin
        Rec."Adjustment Exch. Rate Amount" := Rec."Exchange Rate Amount";
        Rec."Relational Adjmt Exch Rate Amt" := Rec."Relational Exch. Rate Amount";
        exit(true);
    end;
}

page 50108 "Stabyl G/L Setup API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'generalLedgerSetup';
    EntitySetName = 'generalLedgerSetups';
    EntityCaption = 'General Ledger Setup';
    EntitySetCaption = 'General Ledger Setups';
    SourceTable = "General Ledger Setup";
    ODataKeyFields = SystemId;
    InsertAllowed = false;
    DeleteAllowed = false;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Setup)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(lcyCode; Rec."LCY Code") { Caption = 'LCY Code'; }
                field(allowPostingFrom; Rec."Allow Posting From") { Caption = 'Allow Posting From'; }
                field(allowPostingTo; Rec."Allow Posting To") { Caption = 'Allow Posting To'; }
                field(globalDimension1Code; Rec."Global Dimension 1 Code") { Caption = 'Global Dimension 1 Code'; Editable = false; }
                field(globalDimension2Code; Rec."Global Dimension 2 Code") { Caption = 'Global Dimension 2 Code'; Editable = false; }
                field(balanceSheetReport; Rec."Fin. Rep. for Balance Sheet") { Caption = 'Fin. Rep. for Balance Sheet'; Editable = false; }
                field(incomeStatementReport; Rec."Fin. Rep. for Income Stmt.") { Caption = 'Fin. Rep. for Income Stmt.'; Editable = false; }
                field(cashFlowReport; Rec."Fin. Rep. for Cash Flow Stmt") { Caption = 'Fin. Rep. for Cash Flow Stmt'; Editable = false; }
                field(retainedEarningsReport; Rec."Fin. Rep. for Retained Earn.") { Caption = 'Fin. Rep. for Retained Earn.'; Editable = false; }
                // Period a financial report shows when its View by is Default (BC's initial value, Day, shows only the work date)
                field(financialReportPeriodType; Rec."Fin. Rep. Period Type") { Caption = 'Financial Report Period Type'; }
            }
        }
    }

    /// <summary>Creates BC's standard G/L account category tree if the company has none.</summary>
    [ServiceEnabled]
    procedure InitializeAccountCategories(var ActionContext: WebServiceActionContext)
    var
        StabylFinStatements: Codeunit "Stabyl Fin. Statements";
    begin
        StabylFinStatements.EnsureCategories();
        SetResult(ActionContext);
    end;

    /// <summary>
    /// Rebuilds the Balance Sheet, Income Statement, Cash Flow and Retained Earnings row definitions
    /// from the account categories and sets the reports to ACTIVE (out of the blocked DRAFT status).
    /// </summary>
    [ServiceEnabled]
    procedure GenerateFinancialReports(var ActionContext: WebServiceActionContext)
    var
        StabylFinStatements: Codeunit "Stabyl Fin. Statements";
    begin
        StabylFinStatements.GenerateAndActivate();
        SetResult(ActionContext);
    end;

    /// <summary>Creates calendar fiscal years (monthly accounting periods) through the end of next year.</summary>
    [ServiceEnabled]
    procedure CreateFiscalYears(var ActionContext: WebServiceActionContext)
    var
        StabylFinStatements: Codeunit "Stabyl Fin. Statements";
    begin
        StabylFinStatements.EnsureFiscalYears();
        SetResult(ActionContext);
    end;

    local procedure SetResult(var ActionContext: WebServiceActionContext)
    begin
        ActionContext.SetObjectType(ObjectType::Page);
        ActionContext.SetObjectId(Page::"Stabyl G/L Setup API");
        ActionContext.AddEntityKey(Rec.FieldNo(SystemId), Rec.SystemId);
        ActionContext.SetResultCode(WebServiceActionResultCode::Updated);
    end;
}
