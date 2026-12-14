/// <summary>
/// companies({id})/journalBatches: create the Stabyl batches (no number series) and post them with
/// POST journalBatches({id})/Microsoft.NAV.post. Posting runs Gen. Jnl.-Post Batch for every line
/// in the batch, so keep these batches for the Stabyl service only.
/// </summary>
page 50102 "Stabyl Journal Batch API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'journalBatch';
    EntitySetName = 'journalBatches';
    EntityCaption = 'Journal Batch';
    EntitySetCaption = 'Journal Batches';
    SourceTable = "Gen. Journal Batch";
    ODataKeyFields = SystemId;
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Batches)
            {
                field(id; Rec.SystemId) { Caption = 'Id'; Editable = false; }
                field(templateName; Rec."Journal Template Name") { Caption = 'Journal Template Name'; }
                field(name; Rec.Name) { Caption = 'Name'; }
                field(description; Rec.Description) { Caption = 'Description'; }
                field(noSeries; Rec."No. Series") { Caption = 'No. Series'; Editable = false; }
            }
        }
    }

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    var
        StabylPostingMgt: Codeunit "Stabyl Posting Mgt.";
    begin
        StabylPostingMgt.EnsureTemplate(Rec."Journal Template Name");
        Rec.Insert(true);
        // Document numbers come from Stabyl, so the batch must not impose a number series
        Rec."No. Series" := '';
        Rec."Posting No. Series" := '';
        Rec."Bal. Account No." := '';
        Rec.Modify(true);
        exit(false);
    end;

    [ServiceEnabled]
    procedure Post(var ActionContext: WebServiceActionContext)
    var
        StabylPostingMgt: Codeunit "Stabyl Posting Mgt.";
    begin
        StabylPostingMgt.PostBatch(Rec);
        ActionContext.SetObjectType(ObjectType::Page);
        ActionContext.SetObjectId(Page::"Stabyl Journal Batch API");
        ActionContext.AddEntityKey(Rec.FieldNo(SystemId), Rec.SystemId);
        ActionContext.SetResultCode(WebServiceActionResultCode::Deleted);
    end;
}
