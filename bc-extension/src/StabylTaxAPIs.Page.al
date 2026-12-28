// Tax set-up and tax entries (from 1.0.0.15). Every Stabyl company maps its tax codes
// (server/domain.js TAX_CODES) onto the North American sales tax objects: one tax jurisdiction, tax
// area (with one line), tax group and tax detail per code. `npm run bc:setup` creates them and
// `npm run bc:check` reports any drift; the tax control (server/controls/tax.js) reads the tax
// entries BC writes when a journal line carries tax fields. All of these tables are in the W1 base
// app, so the extension still compiles against any localization.

page 50113 "Stabyl Tax Jurisdiction API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxJurisdiction';
    EntitySetName = 'taxJurisdictions';
    EntityCaption = 'Tax Jurisdiction';
    EntitySetCaption = 'Tax Jurisdictions';
    SourceTable = "Tax Jurisdiction";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Jurisdictions)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(taxAccountSales; Rec."Tax Account (Sales)") { Caption = 'Tax Account (Sales)'; }
                field(taxAccountPurchases; Rec."Tax Account (Purchases)") { Caption = 'Tax Account (Purchases)'; }
                field(reportToJurisdiction; Rec."Report-to Jurisdiction") { Caption = 'Report-to Jurisdiction'; }
            }
        }
    }
}

page 50114 "Stabyl Tax Area API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxArea';
    EntitySetName = 'taxAreas';
    EntityCaption = 'Tax Area';
    EntitySetCaption = 'Tax Areas';
    SourceTable = "Tax Area";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Areas)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(description; Rec.Description) { Caption = 'Description'; }
            }
        }
    }
}

page 50115 "Stabyl Tax Area Line API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxAreaLine';
    EntitySetName = 'taxAreaLines';
    EntityCaption = 'Tax Area Line';
    EntitySetCaption = 'Tax Area Lines';
    SourceTable = "Tax Area Line";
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
                field(taxArea; Rec."Tax Area") { Caption = 'Tax Area'; }
                field(taxJurisdictionCode; Rec."Tax Jurisdiction Code") { Caption = 'Tax Jurisdiction Code'; }
                field(calculationOrder; Rec."Calculation Order") { Caption = 'Calculation Order'; }
            }
        }
    }
}

page 50116 "Stabyl Tax Group API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxGroup';
    EntitySetName = 'taxGroups';
    EntityCaption = 'Tax Group';
    EntitySetCaption = 'Tax Groups';
    SourceTable = "Tax Group";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Groups)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(code; Rec.Code) { Caption = 'Code'; }
                field(description; Rec.Description) { Caption = 'Description'; }
            }
        }
    }
}

page 50117 "Stabyl Tax Detail API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxDetail';
    EntitySetName = 'taxDetails';
    EntityCaption = 'Tax Detail';
    EntitySetCaption = 'Tax Details';
    SourceTable = "Tax Detail";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Details)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(taxJurisdictionCode; Rec."Tax Jurisdiction Code") { Caption = 'Tax Jurisdiction Code'; }
                field(taxGroupCode; Rec."Tax Group Code") { Caption = 'Tax Group Code'; }
                field(taxType; Rec."Tax Type") { Caption = 'Tax Type'; }
                field(effectiveDate; Rec."Effective Date") { Caption = 'Effective Date'; }
                field(maximumAmountQty; Rec."Maximum Amount/Qty.") { Caption = 'Maximum Amount/Qty.'; }
                field(taxBelowMaximum; Rec."Tax Below Maximum") { Caption = 'Tax Below Maximum (%)'; }
                field(taxAboveMaximum; Rec."Tax Above Maximum") { Caption = 'Tax Above Maximum (%)'; }
            }
        }
    }
}

page 50118 "Stabyl VAT Posting Setup API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'vatPostingSetup';
    EntitySetName = 'vatPostingSetups';
    EntityCaption = 'VAT Posting Setup';
    EntitySetCaption = 'VAT Posting Setups';
    SourceTable = "VAT Posting Setup";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    DeleteAllowed = false;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Setups)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(vatBusPostingGroup; Rec."VAT Bus. Posting Group") { Caption = 'VAT Bus. Posting Group'; }
                field(vatProdPostingGroup; Rec."VAT Prod. Posting Group") { Caption = 'VAT Prod. Posting Group'; }
                field(vatCalculationType; Rec."VAT Calculation Type") { Caption = 'VAT Calculation Type'; }
                field(vatPercent; Rec."VAT %") { Caption = 'VAT %'; }
                field(salesVatAccount; Rec."Sales VAT Account") { Caption = 'Sales VAT Account'; }
                field(purchaseVatAccount; Rec."Purchase VAT Account") { Caption = 'Purchase VAT Account'; }
            }
        }
    }
}

/// <summary>Read-only: the tax entries BC wrote for posted journal lines that carried tax fields.</summary>
page 50119 "Stabyl Tax Entry API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'taxEntry';
    EntitySetName = 'taxEntries';
    EntityCaption = 'Tax Entry';
    EntitySetCaption = 'Tax Entries';
    SourceTable = "VAT Entry";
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
                field(type; Rec.Type) { Caption = 'Type'; }
                field(base; Rec.Base) { Caption = 'Base'; }
                field(amount; Rec.Amount) { Caption = 'Amount'; }
                field(taxAreaCode; Rec."Tax Area Code") { Caption = 'Tax Area Code'; }
                field(taxGroupCode; Rec."Tax Group Code") { Caption = 'Tax Group Code'; }
                field(taxJurisdictionCode; Rec."Tax Jurisdiction Code") { Caption = 'Tax Jurisdiction Code'; }
                field(taxLiable; Rec."Tax Liable") { Caption = 'Tax Liable'; }
                field(useTax; Rec."Use Tax") { Caption = 'Use Tax'; }
            }
        }
    }
}
