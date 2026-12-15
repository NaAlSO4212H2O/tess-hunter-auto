#include <wasm_simd128.h>
// 周期ごとの足し合わせ。A,B: 作業領域、n2,d2: 1回分のS/Nの材料、H: 長さ、p: 周期（マス目単位）。戻り値: 最大の MES^2、*pos: その位置
__attribute__((export_name("fold")))
float fold(float* A,float* B,const float* n2,const float* d2,int H,double p,int* pos){
  int L=(int)__builtin_ceil(p); if(L>H)L=H;
  {int s=0;for(;s+4<=L;s+=4){wasm_v128_store(A+s,wasm_v128_load(n2+s));wasm_v128_store(B+s,wasm_v128_load(d2+s));}for(;s<L;s++){A[s]=n2[s];B[s]=d2[s];}}
  for(int e=1;;e++){ int b=(int)__builtin_floor(e*p+0.5); if(b>=H)break; int m=H-b<L?H-b:L,s=0; const float*n=n2+b,*d=d2+b;
    for(;s+4<=m;s+=4){ wasm_v128_store(A+s,wasm_f32x4_add(wasm_v128_load(A+s),wasm_v128_load(n+s))); wasm_v128_store(B+s,wasm_f32x4_add(wasm_v128_load(B+s),wasm_v128_load(d+s))); }
    for(;s<m;s++){A[s]+=n[s];B[s]+=d[s];} }
  float pk=0; int ps=0,s=0; v128_t z=wasm_f32x4_splat(0),vm=z,eps=wasm_f32x4_splat(1e-20f);
  for(;s+4<=L;s+=4){ v128_t a=wasm_f32x4_pmax(z,wasm_v128_load(A+s)); vm=wasm_f32x4_pmax(vm,wasm_f32x4_div(wasm_f32x4_mul(a,a),wasm_f32x4_add(wasm_v128_load(B+s),eps))); }
  float q[4]; wasm_v128_store(q,vm); for(int i=0;i<4;i++) if(q[i]>pk)pk=q[i];
  for(int i=s;i<L;i++){ float a=A[i]>0?A[i]:0,v=a*a/(B[i]+1e-20f); if(v>pk)pk=v; }
  *pos=-1; return pk; }
__attribute__((export_name("where")))
int where(const float* A,const float* B,int L,float pk){ int b=0; float m=-1; for(int i=0;i<L;i++){ float a=A[i]>0?A[i]:0,v=a*a/(B[i]+1e-20f); if(v>m){m=v;b=i;} } return b; }
