// Lists preserve calculated values and metadata. Raw financial lines and fee
// components are fetched only when the user opens a single order.
export function summarizeReport(report){
  return {...report,detail:'summary',orders:report.orders.map(order=>{
    const {entries,financeSnapshot,expenseDetails,paymentRegister,...summary}=order;
    const result={...summary,entryCount:entries?.length??order.entryCount??0};
    if(expenseDetails)result.expenseGroupCount=expenseDetails.groups?.length??0;
    if(paymentRegister)result.paymentReferenceCount=paymentRegister.rowCount;
    if(financeSnapshot){const {serviceComponents,...snapshot}=financeSnapshot;result.financeSnapshot={...snapshot,serviceComponentCount:serviceComponents?.length??0};}
    return result;
  })};
}
