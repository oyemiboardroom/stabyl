/// <summary>
/// Read-only: fields other extensions add to a table (No. 50000 and up), e.g. the journal line
/// fields Binary Stream MEM checks when posting. GET tableFields?$filter=tableNumber eq 81
/// </summary>
page 50120 "Stabyl Table Field API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'tableField';
    EntitySetName = 'tableFields';
    EntityCaption = 'Table Field';
    EntitySetCaption = 'Table Fields';
    SourceTable = Field;
    SourceTableView = where("No." = filter(>= 50000), ObsoleteState = filter(<> Removed));
    ODataKeyFields = TableNo, "No.";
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
            repeater(Fields)
            {
                field(tableNumber; Rec.TableNo) { Caption = 'Table No.'; }
                field(tableName; Rec.TableName) { Caption = 'Table Name'; }
                field(fieldNumber; Rec."No.") { Caption = 'Field No.'; }
                field(fieldName; Rec.FieldName) { Caption = 'Field Name'; }
                field(fieldCaption; Rec."Field Caption") { Caption = 'Field Caption'; }
                field(fieldType; Rec."Type Name") { Caption = 'Type'; }
                field(length; Rec.Len) { Caption = 'Length'; }
                field(fieldClass; Rec.Class) { Caption = 'Class'; }
                field(relationTableNumber; Rec.RelationTableNo) { Caption = 'Relation Table No.'; }
                field(relationFieldNumber; Rec.RelationFieldNo) { Caption = 'Relation Field No.'; }
                field(enabled; Rec.Enabled) { Caption = 'Enabled'; }
            }
        }
    }
}
