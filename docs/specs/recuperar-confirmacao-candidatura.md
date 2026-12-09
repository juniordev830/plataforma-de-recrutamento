# Recuperação de confirmação de candidatura

Se um envio ficou gravado, mas o navegador não recebeu a confirmação,
a próxima tentativa pode retornar o conflito de candidatura existente.
A interface mantém a mensagem junto à vaga e atualiza "Minhas
candidaturas" apenas com uma consulta da mesma sessão, sem reenvio
automático. Outros conflitos e erros continuam sendo tratados como
falhas comuns. O registro continua único.

Para distinguir o conflito de duplicidade de outros HTTP 409,
a API inclui um código aditivo somente nessa resposta, preservando
status e mensagem.
