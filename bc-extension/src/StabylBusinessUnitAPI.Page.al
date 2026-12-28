// Business units of the consolidation company (Stabyl Group), one per Stabyl company, used by
// `npm run bc:setup` (create and check them) and the API server (each month's average and closing
// rate as the Income and Balance Currency Factor, server/consolidation.js). From 1.0.0.14.
// Currency factors are units of the business unit's currency per 1 unit of the group's LCY.
// The Business Unit table has both factors non-editable (BC's page sets them through its exchange
// rate dialog), so they are bound to page variables and copied to the record on validate (1.0.0.16).

page 50112 "Stabyl Business Unit API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'businessUnit';
    EntitySetName = 'businessUnits';
    EntityCaption = 'Business Unit';
    EntitySetCaption = 'Business Units';
    SourceTable = "Business Unit";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Units)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(name; Rec.Name) { Caption = 'Name'; }
                field(companyName; Rec."Company Name") { Caption = 'Company Name'; }
                field(currencyCode; Rec."Currency Code") { Caption = 'Currency Code (blank = the group''s LCY)'; }
                field(consolidate; Rec.Consolidate) { Caption = 'Consolidate'; }
                field(consolidationPct; Rec."Consolidation %") { Caption = 'Consolidation %'; }
                field(startingDate; Rec."Starting Date") { Caption = 'Starting Date'; }
                field(endingDate; Rec."Ending Date") { Caption = 'Ending Date'; }
                field(incomeCurrencyFactor; IncomeCurrencyFactor)
                {
                    Caption = 'Income Currency Factor (average rate)';
                    DecimalPlaces = 0 : 15;
                    trigger OnValidate()
                    begin
                        Rec."Income Currency Factor" := IncomeCurrencyFactor;
                    end;
                }
                field(balanceCurrencyFactor; BalanceCurrencyFactor)
                {
                    Caption = 'Balance Currency Factor (closing rate)';
                    DecimalPlaces = 0 : 15;
                    trigger OnValidate()
                    begin
                        Rec."Balance Currency Factor" := BalanceCurrencyFactor;
                    end;
                }
                field(lastBalanceCurrencyFactor; Rec."Last Balance Currency Factor") { Caption = 'Last Balance Currency Factor'; Editable = false; }
                field(residualAccount; Rec."Residual Account") { Caption = 'Residual Account'; }
                field(exchRateGainsAccount; Rec."Exch. Rate Gains Acc.") { Caption = 'Exch. Rate Gains Acc.'; }
                field(exchRateLossesAccount; Rec."Exch. Rate Losses Acc.") { Caption = 'Exch. Rate Losses Acc.'; }
                field(compExchRateGainsAccount; Rec."Comp. Exch. Rate Gains Acc.") { Caption = 'Comp. Exch. Rate Gains Acc.'; }
                field(compExchRateLossesAccount; Rec."Comp. Exch. Rate Losses Acc.") { Caption = 'Comp. Exch. Rate Losses Acc.'; }
                field(equityExchRateGainsAccount; Rec."Equity Exch. Rate Gains Acc.") { Caption = 'Equity Exch. Rate Gains Acc.'; }
                field(equityExchRateLossesAccount; Rec."Equity Exch. Rate Losses Acc.") { Caption = 'Equity Exch. Rate Losses Acc.'; }
                field(minorityExchRateGainsAccount; Rec."Minority Exch. Rate Gains Acc.") { Caption = 'Minority Exch. Rate Gains Acc.'; }
                field(minorityExchRateLossesAccount; Rec."Minority Exch. Rate Losses Acc") { Caption = 'Minority Exch. Rate Losses Acc.'; }
                field(lastRun; Rec."Last Run") { Caption = 'Last Run'; Editable = false; }
            }
        }
    }

    var
        IncomeCurrencyFactor: Decimal;
        BalanceCurrencyFactor: Decimal;

    trigger OnAfterGetRecord()
    begin
        IncomeCurrencyFactor := Rec."Income Currency Factor";
        BalanceCurrencyFactor := Rec."Balance Currency Factor";
    end;

    trigger OnNewRecord(BelowxRec: Boolean)
    begin
        IncomeCurrencyFactor := 0;
        BalanceCurrencyFactor := 0;
    end;
}
